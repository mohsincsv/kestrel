import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { kernelInstanceArgs } from "../guardian.js";

export type KernelStatus = "success" | "error" | "timeout" | "cancelled" | "transport_error";

export interface KernelError {
  ename: string;
  evalue: string;
  traceback?: string;
}

export interface KernelResult {
  status: KernelStatus;
  executionCount: number | null;
  error: KernelError | null;
  /** The kernel's namespace was discarded (an interrupt did not settle, or the process died). */
  resetRequired: boolean;
  content: Array<{ type: "text"; text: string }>;
}

export type KernelFrame =
  | { type: "started"; id: string }
  | { type: "stream"; id: string; name: "stdout" | "stderr"; text: string }
  | ({ type: "result"; id: string } & KernelResult);

export interface KernelSessionSpec {
  /** `<sessionDir>/.kernel-state`: holds `outputs/` and `board.json`. */
  stateDir: string;
  /** Working directory for the kernel; defaults to `stateDir`. */
  cwd?: string;
  /** Extra environment, e.g. KESTREL_WORKSPACE_PATH or KESTREL_RLM_MAX_PER_MINUTE. */
  env?: Record<string, string>;
}

/** Whether `/internal/rlm` may run one completion for a kernel token, and for which session. */
export type RlmAdmission = { ok: true; sessionId: string } | { ok: false; status: 401 | 409 | 429; error: string };

export interface KernelManagerOptions {
  bridgeUrl: string;
  session: (sessionId: string) => KernelSessionSpec;
  /** One `<pid>.json` per live kernel, so the next run can kill kernels a crashed bridge left behind. */
  pidDir: string;
  idleMs?: number;
  python?: string;
  log?: (sessionId: string, line: string) => void;
}

export const KERNEL_SCRIPT = fileURLToPath(new URL("../kernel/kernel.py", import.meta.url));
const INTERRUPT_GRACE_MS = 5_000;
const HOST_SLACK_MS = 5_000;
const READY_TIMEOUT_MS = 15_000;
const STOP_GRACE_MS = 1_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const STATUSES = new Set<KernelStatus>(["success", "error", "timeout", "cancelled"]);

interface Job {
  id: string;
  code: string;
  timeoutMs: number;
  onFrame?: (frame: KernelFrame) => void;
  cancelRequested: boolean;
  rlmCalls: number;
  settle: (result: KernelResult) => void;
}

interface RlmLimits {
  perExecution: number;
  perMinute: number;
}

interface Kernel {
  child: ChildProcess;
  pid: number;
  token: string;
  /** Read from the same environment the kernel got, so the bridge enforces the caps the kernel advertises. */
  rlm: RlmLimits;
  pending?: Job;
  stopping: boolean;
  exited: Promise<void>;
}

interface Lane {
  queue: Job[];
  running?: Job;
  kernel?: Kernel;
  idle?: NodeJS.Timeout;
  disposed: boolean;
  /** When each admitted rlm.ask of the last minute arrived. */
  rlmTimes: number[];
}

const outcome = (status: KernelStatus, text = "", error: KernelError | null = null, resetRequired = false): KernelResult => ({
  status,
  executionCount: null,
  error,
  resetRequired,
  content: [{ type: "text", text }],
});

export class KernelManager {
  private readonly lanes = new Map<string, Lane>();
  private readonly tokens = new Map<string, string>();
  private readonly idleMs: number;
  private readonly python: string;
  private readonly log: (sessionId: string, line: string) => void;
  private nextId = 0;

  constructor(private readonly opts: KernelManagerOptions) {
    this.idleMs = opts.idleMs ?? 10 * 60_000;
    this.python = opts.python ?? "python3";
    this.log = opts.log ?? ((id, line) => process.stderr.write(`[kernel ${id}] ${line}\n`));
    mkdirSync(opts.pidDir, { recursive: true });
    this.sweepOrphans();
  }

  execute(sessionId: string, code: string, timeoutMs: number, onFrame?: (frame: KernelFrame) => void): Promise<KernelResult> {
    const lane = this.lane(sessionId);
    return new Promise<KernelResult>((resolve) => {
      let done = false;
      const job: Job = {
        id: `exec-${++this.nextId}`,
        code,
        timeoutMs,
        onFrame,
        cancelRequested: false,
        rlmCalls: 0,
        settle: (result) => {
          if (done) return;
          done = true;
          resolve(result);
        },
      };
      lane.queue.push(job);
      this.pump(sessionId, lane);
    });
  }

  /** Cancels the running execution and every queued one for the session. */
  interrupt(sessionId: string): void {
    const lane = this.lanes.get(sessionId);
    if (!lane) return;
    this.cancelQueued(lane);
    const job = lane.running;
    if (!job) return;
    job.cancelRequested = true;
    if (lane.kernel?.pending === job) this.send(lane.kernel, { type: "interrupt", id: job.id });
  }

  async dispose(sessionId: string): Promise<void> {
    const lane = this.lanes.get(sessionId);
    if (!lane) return;
    this.lanes.delete(sessionId);
    lane.disposed = true;
    this.cancelQueued(lane);
    if (lane.running) lane.running.cancelRequested = true;
    clearTimeout(lane.idle);
    if (lane.kernel) await this.stop(lane.kernel);
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.lanes.keys()].map((id) => this.dispose(id)));
  }

  /** The session a kernel token belongs to: how `/internal/rlm` authenticates a kernel. */
  sessionForToken(token: string | undefined): string | undefined {
    return token ? this.tokens.get(token) : undefined;
  }

  /**
   * The bridge's copy of the kernel's rlm.ask caps. Cell code can reset the kernel's counters or post with the
   * token itself, so a token only works while its kernel runs a cell, and each ask is charged here as well.
   */
  admitRlm(token: string | undefined): RlmAdmission {
    const sessionId = this.sessionForToken(token);
    if (!sessionId) return { ok: false, status: 401, error: "unknown kernel token" };
    const lane = this.lanes.get(sessionId);
    const kernel = lane?.kernel;
    const job = kernel && kernel.token === token ? kernel.pending : undefined;
    if (!lane || !kernel || !job) return { ok: false, status: 409, error: "rlm.ask works only while a cell is running" };
    if (job.rlmCalls >= kernel.rlm.perExecution) {
      return { ok: false, status: 429, error: `rlm.ask limit reached: ${kernel.rlm.perExecution} calls already made in this execution` };
    }
    const now = Date.now();
    lane.rlmTimes = lane.rlmTimes.filter((t) => now - t < 60_000);
    if (lane.rlmTimes.length >= kernel.rlm.perMinute) {
      return { ok: false, status: 429, error: `rlm.ask rate limit reached: ${kernel.rlm.perMinute} calls in the last minute` };
    }
    job.rlmCalls++;
    lane.rlmTimes.push(now);
    return { ok: true, sessionId };
  }

  pidOf(sessionId: string): number | undefined {
    return this.lanes.get(sessionId)?.kernel?.pid;
  }

  private lane(sessionId: string): Lane {
    let lane = this.lanes.get(sessionId);
    if (!lane) {
      lane = { queue: [], disposed: false, rlmTimes: [] };
      this.lanes.set(sessionId, lane);
    }
    return lane;
  }

  private cancelQueued(lane: Lane): void {
    for (const job of lane.queue.splice(0)) job.settle(outcome("cancelled"));
  }

  private pump(sessionId: string, lane: Lane): void {
    if (lane.running || lane.disposed) return;
    const job = lane.queue.shift();
    if (!job) {
      this.armIdle(lane);
      return;
    }
    clearTimeout(lane.idle);
    lane.running = job;
    void this.run(sessionId, lane, job).finally(() => {
      lane.running = undefined;
      this.pump(sessionId, lane);
    });
  }

  private armIdle(lane: Lane): void {
    clearTimeout(lane.idle);
    const kernel = lane.kernel;
    if (!kernel) return;
    lane.idle = setTimeout(() => {
      if (!lane.running && lane.queue.length === 0 && lane.kernel === kernel) void this.stop(kernel);
    }, this.idleMs);
    lane.idle.unref();
  }

  private async run(sessionId: string, lane: Lane, job: Job): Promise<void> {
    let kernel: Kernel;
    try {
      kernel = lane.kernel && !lane.kernel.stopping ? lane.kernel : await this.start(sessionId, lane);
    } catch (err) {
      job.settle(outcome("transport_error", "", { ename: "KernelStartError", evalue: String(err instanceof Error ? err.message : err) }));
      return;
    }
    if (job.cancelRequested || lane.disposed) {
      job.settle(outcome("cancelled"));
      if (lane.disposed) await this.stop(kernel);
      return;
    }
    const finished = new Promise<void>((resolve) => {
      const settle = job.settle;
      job.settle = (result) => {
        settle(result);
        resolve();
      };
    });
    kernel.pending = job;
    this.send(kernel, { type: "execute", id: job.id, code: job.code, timeout: job.timeoutMs > 0 ? job.timeoutMs / 1000 : null });
    let guard: NodeJS.Timeout | undefined;
    const guardMs = job.timeoutMs + INTERRUPT_GRACE_MS + HOST_SLACK_MS;
    // Node fires a timer longer than MAX_TIMER_MS at once, which would kill a healthy kernel.
    if (job.timeoutMs > 0 && guardMs <= MAX_TIMER_MS) {
      guard = setTimeout(() => {
        this.log(sessionId, `no result ${INTERRUPT_GRACE_MS + HOST_SLACK_MS} ms past the timeout; killing pid ${kernel.pid}`);
        kernel.child.kill("SIGKILL");
      }, guardMs);
    }
    await finished;
    clearTimeout(guard);
  }

  private start(sessionId: string, lane: Lane): Promise<Kernel> {
    const spec = this.opts.session(sessionId);
    const outputsDir = join(spec.stateDir, "outputs");
    mkdirSync(outputsDir, { recursive: true });
    const token = randomBytes(24).toString("hex");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...spec.env,
      KESTREL_SESSION_ID: sessionId,
      KESTREL_KERNEL_STATE_DIR: spec.stateDir,
      KESTREL_OUTPUTS_DIR: outputsDir,
      KESTREL_BRIDGE_URL: this.opts.bridgeUrl,
      KESTREL_KERNEL_TOKEN: token,
    };
    const rlm: RlmLimits = { perExecution: envLimit(env.KESTREL_RLM_MAX_PER_EXECUTION, 40), perMinute: envLimit(env.KESTREL_RLM_MAX_PER_MINUTE, 120) };
    const child = spawn(this.python, ["-B", KERNEL_SCRIPT, ...kernelInstanceArgs()], { cwd: spec.cwd ?? spec.stateDir, stdio: ["pipe", "pipe", "pipe"], env });
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    return new Promise<Kernel>((resolve, reject) => {
      let kernel: Kernel | undefined;
      const fail = (why: string) => {
        clearTimeout(readyTimer);
        child.kill("SIGKILL");
        reject(new Error(why));
      };
      const readyTimer = setTimeout(() => fail(`kernel sent no ready frame within ${READY_TIMEOUT_MS} ms`), READY_TIMEOUT_MS);
      child.once("error", (err) => fail(`cannot start ${this.python}: ${err.message}`));
      child.stdin!.on("error", (err) => this.log(sessionId, `stdin: ${err.message}`));
      createInterface({ input: child.stderr! }).on("line", (line) => this.log(sessionId, line));
      createInterface({ input: child.stdout! }).on("line", (line) => {
        const frame = parseFrame(line);
        if (!frame) {
          this.log(sessionId, `unparseable frame: ${line.slice(0, 200)}`);
        } else if (frame.type === "ready") {
          clearTimeout(readyTimer);
          kernel = { child, pid: frame.pid, token, rlm, stopping: false, exited };
          lane.kernel = kernel;
          this.tokens.set(token, sessionId);
          writeFileSync(this.pidFile(frame.pid), JSON.stringify({ pid: frame.pid, sessionId, ownerPid: process.pid, script: KERNEL_SCRIPT }));
          resolve(kernel);
        } else if (kernel) {
          this.deliver(sessionId, kernel, frame);
        }
      });
      child.once("exit", (code, signal) => {
        if (!kernel) return fail(`kernel exited before it was ready (code ${code}, signal ${signal})`);
        this.tokens.delete(token);
        if (lane.kernel === kernel) lane.kernel = undefined;
        try {
          unlinkSync(this.pidFile(kernel.pid));
        } catch {
          // never written or already swept
        }
        const job = kernel.pending;
        kernel.pending = undefined;
        if (!job) return;
        job.settle(
          kernel.stopping
            ? outcome("cancelled", "", null, true)
            : outcome("transport_error", "", { ename: "KernelDied", evalue: `kernel exited (code ${code}, signal ${signal})` }, true),
        );
      });
    });
  }

  private deliver(sessionId: string, kernel: Kernel, frame: KernelFrame): void {
    const job = kernel.pending;
    if (!job || frame.id !== job.id) {
      this.log(sessionId, `frame for an execution that is not running: ${frame.type} ${frame.id}`);
      return;
    }
    try {
      job.onFrame?.(frame);
    } catch (err) {
      this.log(sessionId, `onFrame threw: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (frame.type !== "result") return;
    kernel.pending = undefined;
    // A reset kernel exits on its own; detach it now so the next job starts a fresh one instead of racing the exit.
    if (frame.resetRequired) void this.stop(kernel);
    const { type: _type, id: _id, ...result } = frame;
    job.settle(result);
  }

  private send(kernel: Kernel, request: object): void {
    if (kernel.child.stdin?.writable) kernel.child.stdin.write(`${JSON.stringify(request)}\n`);
  }

  private async stop(kernel: Kernel): Promise<void> {
    kernel.stopping = true;
    kernel.child.stdin?.end();
    const timer = setTimeout(() => kernel.child.kill("SIGKILL"), STOP_GRACE_MS);
    await kernel.exited;
    clearTimeout(timer);
  }

  private pidFile(pid: number): string {
    return join(this.opts.pidDir, `${pid}.json`);
  }

  private sweepOrphans(): void {
    for (const name of readdirSync(this.opts.pidDir)) {
      if (!/^\d+\.json$/.test(name)) continue;
      const file = join(this.opts.pidDir, name);
      let record: { pid?: unknown; ownerPid?: unknown };
      try {
        record = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        record = {};
      }
      const { pid, ownerPid } = record;
      if (typeof ownerPid === "number" && ownerPid !== process.pid && alive(ownerPid)) continue;
      if (typeof pid === "number" && alive(pid) && commandOf(pid).includes(KERNEL_SCRIPT)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // exited between the check and the kill
        }
      }
      unlinkSync(file);
    }
  }
}

/** Parses a cap the way the kernel's rlm.py does: a whole number, or the default. */
function envLimit(raw: string | undefined, fallback: number): number {
  return raw !== undefined && /^\s*-?\d+\s*$/.test(raw) ? Number(raw) : fallback;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function commandOf(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  } catch {
    return "";
  }
}

function parseFrame(line: string): KernelFrame | { type: "ready"; pid: number } | undefined {
  let v: any;
  try {
    v = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!v || typeof v !== "object") return undefined;
  if (v.type === "ready") return typeof v.pid === "number" ? { type: "ready", pid: v.pid } : undefined;
  if (typeof v.id !== "string") return undefined;
  if (v.type === "started") return { type: "started", id: v.id };
  if (v.type === "stream") {
    return (v.name === "stdout" || v.name === "stderr") && typeof v.text === "string" ? { type: "stream", id: v.id, name: v.name, text: v.text } : undefined;
  }
  if (v.type === "result" && STATUSES.has(v.status) && Array.isArray(v.content)) {
    return {
      type: "result",
      id: v.id,
      status: v.status,
      executionCount: typeof v.executionCount === "number" ? v.executionCount : null,
      error: v.error && typeof v.error.ename === "string" ? { ename: v.error.ename, evalue: String(v.error.evalue ?? ""), traceback: v.error.traceback } : null,
      resetRequired: v.resetRequired === true,
      content: v.content.filter((c: any) => c?.type === "text" && typeof c.text === "string"),
    };
  }
  return undefined;
}
