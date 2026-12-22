import type { ModelRef } from "../../shared/swarm.js";
import { type CallTicket, type ModelCascade, SpendCapError } from "./model-cascade.js";
import type { ExecResult, Probe, Sandbox } from "./sandbox.js";
import type { Handoff } from "./scheduler.js";
import { MAX_CHECKS, MAX_PROBES, PROBE_MS, type Tries } from "./tries.js";
import { RunAbortedError } from "./verifier-gate.js";
import { taskText, WorkerError } from "./workers.js";

// What an agent trajectory's session may touch. The session has no built-in tools: its one tool, `candidate`, acts on the
// trajectory's execroot only through the sandbox's confined file API, and its model calls are metered one by one through the cascade.

/** The trajectory's execroot, its lease and its meter, which the session's tool and hooks reach by session id. */
export interface TrajectoryAccess {
  handoff: Handoff;
  sandbox: Pick<Sandbox, "readFile" | "writeFile" | "deleteFile" | "snapshot">;
  tries: Tries;
  /** Aborted when the lease expires or the owner stops the run. Every action checks it first. */
  signal: AbortSignal;
  meter: SessionMeter;
  /** Extends the lease. False once it is lost. */
  renew(): boolean;
  /** Writes and deletes that went through, so a session that changed nothing can be told apart. */
  changes: number;
}

const live = new Map<string, TrajectoryAccess>();

export const attachTrajectory = (sessionId: string, access: TrajectoryAccess): void => void live.set(sessionId, access);
export const detachTrajectory = (sessionId: string): void => void live.delete(sessionId);
export const trajectoryAccess = (sessionId: string): TrajectoryAccess | undefined => live.get(sessionId);

export class TurnCapError extends WorkerError {}

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning?: number; cost: { total: number } };

/**
 * One session's spend. Each model call reserves its own upper bound before it is sent (the request's bytes bound its input
 * tokens, the model's output ceiling bounds its output) and settles the real usage after, so spend never passes a cap and a
 * long session never holds a reservation for calls it has not made.
 */
export class SessionMeter {
  private ticket: CallTicket | null = null;
  private calls = 0;
  /** Why the meter stopped the session, when it did. */
  stopped: Error | null = null;

  constructor(
    private readonly cascade: ModelCascade,
    private readonly runId: string,
    readonly maxTurns: number,
    private readonly trajectoryId?: string,
    private readonly model?: ModelRef,
  ) {}

  /** Reserves the next call. Throws SpendCapError or TurnCapError, and the caller must not send the request then. */
  begin(requestJson: string, modelMaxTokens: number): void {
    this.settleOpenAsFailed(new Error("a new request started before the last one finished"));
    if (this.calls >= this.maxTurns) throw new TurnCapError(`the session used its ${this.maxTurns} model calls`);
    const limit = this.cascade.outputLimit();
    if (!(modelMaxTokens > 0) || modelMaxTokens > limit) throw new WorkerError(`the session's model may write ${modelMaxTokens || "an unknown number of"} tokens a call, over the cascade's ${limit} limit, so a call cannot be priced`);
    this.ticket = this.cascade.beginCall(this.runId, "explore", { inputBytes: Buffer.byteLength(requestJson), maxTokens: modelMaxTokens, trajectoryId: this.trajectoryId, model: this.model });
    this.calls++;
  }

  /** Settles the open call from the assistant message pi finished. A failed call that reported no usage is charged its reservation. */
  end(message: { model?: string; usage?: Usage; stopReason?: string; errorMessage?: string }): void {
    const ticket = this.ticket;
    if (!ticket) return;
    this.ticket = null;
    const u = message.usage;
    const tokens = u ? u.input + u.cacheRead + u.cacheWrite + u.output : 0;
    if (!u || (tokens === 0 && (message.stopReason === "error" || message.stopReason === "aborted"))) {
      ticket.fail(new Error(message.errorMessage ?? "the call ended without reporting usage"));
      return;
    }
    ticket.succeed({ inputTokens: u.input + u.cacheRead + u.cacheWrite, outputTokens: u.output + (u.reasoning ?? 0), costUsd: u.cost.total, model: message.model ?? "unknown" });
  }

  /** Records that the meter, not the model, ended the session. The first reason stands. */
  stop(err: unknown): void {
    this.stopped ??= err instanceof Error ? err : new Error(String(err));
  }

  /** Charges a call still open when the session closed, in full, since its usage never arrived. */
  close(): void {
    this.settleOpenAsFailed(new Error("the session closed before the call reported usage"));
  }

  private settleOpenAsFailed(err: Error): void {
    const ticket = this.ticket;
    this.ticket = null;
    ticket?.fail(err);
  }
}

export function isSpendCap(err: unknown): err is SpendCapError {
  return err instanceof SpendCapError;
}

const READ_LIMIT = 64 * 1024;
const LIST_LIMIT = 200;
const FILE_ACTIONS = ["read", "write", "list", "delete"] as const;
export const CANDIDATE_ACTIONS = [...FILE_ACTIONS, "check", "run"] as const;

export interface CandidateRequest {
  action: (typeof FILE_ACTIONS)[number];
  path?: string;
  content?: string;
}

export interface CandidateReply {
  text: string;
  isError?: boolean;
}

const fail = (text: string): CandidateReply => ({ text, isError: true });
const LEASE_GONE = "This trajectory's lease is gone, so nothing more can be read or written. Stop.";

/** One `candidate` action on the trajectory's execroot. Never throws: a refused path or a lost lease comes back as an error reply. */
export function runCandidateAction(access: TrajectoryAccess, req: CandidateRequest): CandidateReply {
  if (access.signal.aborted) return fail(LEASE_GONE);
  const { sandbox } = access;
  const path = req.path?.trim();
  try {
    switch (req.action) {
      case "list": {
        const prefix = path ? `${path.replace(/\/+$/, "")}/` : "";
        const rows = [...sandbox.snapshot()].filter(([p]) => p.startsWith(prefix) || p === path).sort(([a], [b]) => a.localeCompare(b));
        const shown = rows.slice(0, LIST_LIMIT).map(([p, data]) => `${p} (${data.length} bytes)`);
        return { text: shown.length ? `${shown.join("\n")}${rows.length > LIST_LIMIT ? `\n... and ${rows.length - LIST_LIMIT} more` : ""}` : "No files." };
      }
      case "read": {
        if (!path) return fail("`path` is required to read a file.");
        const data = sandbox.readFile(path);
        if (data.includes(0)) return { text: `${path} is binary (${data.length} bytes), so it is not shown.` };
        const text = data.toString("utf8");
        return { text: text.length > READ_LIMIT ? `${text.slice(0, READ_LIMIT)}\n... (${data.length - READ_LIMIT} more bytes not shown)` : text };
      }
      case "write": {
        if (!path) return fail("`path` is required to write a file.");
        if (typeof req.content !== "string") return fail("`content` is required to write a file. It replaces the whole file.");
        sandbox.writeFile(path, req.content);
        access.changes++;
        return { text: `Wrote ${path} (${Buffer.byteLength(req.content)} bytes).` };
      }
      case "delete": {
        if (!path) return fail("`path` is required to delete a file.");
        sandbox.deleteFile(path);
        access.changes++;
        return { text: `Deleted ${path}.` };
      }
    }
  } catch (err) {
    // The OS error text names the execroot's absolute path, which the model has no business seeing.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return fail(`No such file: ${path}`);
    if (code === "EISDIR" || code === "ENOTDIR") return fail(`${path} is a directory or sits under a file, not a file you can ${req.action}.`);
    if (code) return fail(`Could not ${req.action} ${path}.`);
    return fail(err instanceof Error ? err.message : String(err));
  }
  return fail(`Unknown action ${JSON.stringify(req.action)}.`);
}

const CODE_LIMIT = 64 * 1024;
const STDOUT_SHOWN = 4000;
const STDERR_SHOWN = 1500;
const tail = (text: string, limit: number) => (text.length > limit ? `... (${text.length - limit} earlier characters not shown)\n${text.slice(-limit)}` : text);

function probeText(out: ExecResult): string {
  const end = out.timedOut ? `Stopped at the ${PROBE_MS / 1000} s limit.` : out.code === 0 ? `Finished in ${out.ms} ms.` : `Ended with ${out.code === null ? out.signal : `exit code ${out.code}`} after ${out.ms} ms.`;
  const parts = [["Output", out.stdout, STDOUT_SHOWN], ["Errors", out.stderr, STDERR_SHOWN]] as const;
  return [end, ...parts.flatMap(([name, text, limit]) => (text.trim() ? [`${name}:\n${tail(text.trimEnd(), limit)}`] : []))].join("\n") + (out.stdout.trim() || out.stderr.trim() ? "" : "\nIt printed nothing.");
}

/** One `check` or `run` on the trajectory's copy. Never throws. A check says whether the first rung passed and its score, never why: a verifier's note can quote a hidden case. */
export async function runCandidateTry(access: TrajectoryAccess, req: { action: "check" | "run"; code?: string; language?: Probe["language"] }): Promise<CandidateReply> {
  if (access.signal.aborted) return fail(LEASE_GONE);
  try {
    if (req.action === "run") {
      if (!req.code?.trim()) return fail("`content` is required to run: the code itself.");
      if (Buffer.byteLength(req.code) > CODE_LIMIT) return fail(`The code is over the ${CODE_LIMIT / 1024} KB limit.`);
      const out = await access.tries.probe({ language: req.language ?? "javascript", code: req.code });
      if (out === "none-left") return fail(`You have used your ${MAX_PROBES} runs.`);
      return out.aborted ? fail(LEASE_GONE) : { text: probeText(out) };
    }
    const c = await access.tries.check();
    if (access.signal.aborted) return fail(LEASE_GONE);
    switch (c.kind) {
      case "unchanged":
        return { text: "Your copy is the same as the parent, so there is nothing to check." };
      case "protected":
        return fail(`Your copy changes ${c.paths.join(", ")}, which is protected, so it would be rejected. Undo that first.`);
      case "unavailable":
        return fail("This program's first rung cannot be tried from here. Submit your best change.");
      case "none-left":
        return fail(`You have used your ${MAX_CHECKS} checks.`);
      case "scored": {
        const { direction } = access.handoff;
        if (!c.pass) return { text: "Failed the first rung. The verifier does not say why. A candidate in this state would be dropped." };
        const beside = c.score === undefined ? "" : ` It scores ${c.score}${c.parentScore === undefined ? "" : `, and the parent scores ${c.parentScore} on the same rung`}. ${direction === "maximize" ? "Higher" : "Lower"} is better.`;
        return { text: `Passed the first rung.${beside} This is a quick check on its own scale. The full verifier decides.` };
      }
    }
  } catch (err) {
    if (err instanceof RunAbortedError || access.signal.aborted) return fail(LEASE_GONE);
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/** The session's system prompt: the handoff and nothing else, no chat log and no notes. */
export function agentPrompt(h: Handoff, maxTurns: number): string {
  return [
    "You are a Kestrel swarm worker. #kestrel-swarm agent",
    ...taskText(h),
    `Your one tool is \`candidate\`. It reads, writes, lists and deletes files in your own copy of the parent artifact, with paths relative to its root. A write replaces the whole file.`,
    `It also lets you try things. \`check\` scores your copy on the verifier's quick first rung, up to ${MAX_CHECKS} times. \`run\` runs code you write beside your files, up to ${MAX_PROBES} times: use it to measure or test an idea. Your files are read-only to that code and nothing it writes is kept, so change files with \`write\`.`,
    `You have ${maxTurns} model calls in all. Read what you need, write the new files, check them, then reply with one line saying what you changed and stop.`,
    `Parent files:\n${h.files.map((f) => `${f.path} (${f.bytes} bytes)`).join("\n")}`,
  ].join("\n\n");
}
