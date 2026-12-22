import { execFileSync, spawn } from "node:child_process";
import { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, unlinkSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { type JailKind, type JailLimits, detectJail, jailCommand, jailedEnv, removeTree, sweepStaleWork, toolchainDirs, workPrefix } from "./jail-cli.js";
import { artifactPathProblem, SCRATCH_DIR } from "./paths.js";
import { type FileMap, modeOf, readTree } from "./program-store.js";

export class SandboxEscapeError extends Error {}

const ENV_ALLOW = ["PATH", "LANG", "LC_ALL", "TZ"];
const OUTPUT_LIMIT = 1_000_000;
/** How long a command's output pipes get to drain after the command itself has exited. */
const DRAIN_MS = 100;

const baseEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const name of ENV_ALLOW) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  return env;
};

/** The environment a sandboxed command gets: an allowlist plus HOME and TMPDIR inside `root`. */
export function strippedEnv(root: string, extra: Record<string, string> = {}): Record<string, string> {
  return { ...jailedEnv(root, process.env), ...extra };
}

/**
 * The environment of a trusted verifier command. HOME and TMPDIR are empty directories the caller made outside the candidate, so
 * nothing a candidate ships can be picked up through them, and the interpreters' per-user import hooks are switched off.
 */
export function trustedEnv(dirs: { home: string; tmp: string }, extra: Record<string, string> = {}): Record<string, string> {
  return { ...baseEnv(), HOME: dirs.home, TMPDIR: dirs.tmp, NODE_NO_WARNINGS: "1", PYTHONNOUSERSITE: "1", PYTHONSAFEPATH: "1", PYTHONDONTWRITEBYTECODE: "1", ...extra };
}

export interface ExecResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  ms: number;
}

export interface ExecOptions {
  timeoutMs: number;
  /** Extra environment on top of the stripped one. Never holds secrets: callers pass only what the command needs. */
  env?: Record<string, string>;
  cwd?: string;
  /** Run unjailed even when a jail exists. For trusted commands that must read verifier files. */
  jailed?: boolean;
  /** Resource ceilings for this command, on top of the defaults. */
  limits?: Partial<JailLimits>;
  signal?: AbortSignal;
}

export const PROBE_LANGUAGES = ["javascript", "python"] as const;

/** Code a worker wrote to try something on its files: a JavaScript module or a Python script. */
export interface Probe {
  language: (typeof PROBE_LANGUAGES)[number];
  code: string;
}

const PROBE_ARGV: Record<Probe["language"], (code: string) => string[]> = {
  javascript: (code) => [process.execPath, "--input-type=module", "-e", code],
  python: (code) => ["python3", "-c", code],
};
const PROBE_MEMORY_MB = 512;

/** Process groups of commands still running. They are killed when the engine shuts down or the process exits. */
const liveGroups = new Set<number>();
let exitHook = false;

function killPid(pid: number, group: boolean): void {
  try {
    process.kill(group ? -pid : pid, "SIGKILL");
  } catch {
    // already gone
  }
}

export function killAllChildren(): void {
  for (const pgid of liveGroups) killPid(pgid, true);
  liveGroups.clear();
}

/** Pids below `pid` in the process tree right now, found before the tree is cut so a command that moved to its own group is still reached. */
function descendants(pid: number): number[] {
  try {
    const children = new Map<number, number[]>();
    for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 3000 }).split("\n")) {
      const [p, pp] = line.trim().split(/\s+/).map(Number);
      if (Number.isInteger(p) && Number.isInteger(pp)) children.set(pp, [...(children.get(pp) ?? []), p]);
    }
    const out: number[] = [];
    for (const queue = [pid]; queue.length; ) for (const c of children.get(queue.shift()!) ?? []) if (!out.includes(c)) out.push(c), queue.push(c);
    return out;
  } catch {
    return [];
  }
}

export interface ExecJail {
  kind: JailKind;
  root: string;
  /** The only place the command may write, when that is not `root`. */
  scratch?: string;
  /** Whether it may start other processes. Defaults to true. */
  processes?: boolean;
  deny: string[];
  limits?: Partial<JailLimits>;
}

/**
 * Runs `argv` with a hard wall-clock limit, optionally inside the jail. The result arrives when the command exits plus a short
 * drain, not when every output pipe closes, so a grandchild that holds a pipe open cannot hold the caller. The command's whole
 * process group, and any descendant that left it, is killed at the limit, on abort and when the engine shuts down.
 */
export function execLimited(argv: string[], cwd: string, env: Record<string, string>, timeoutMs: number, jail: ExecJail | null, opts: { signal?: AbortSignal; argv0?: string } = {}): Promise<ExecResult> {
  const started = Date.now();
  const { cmd, args } = jail ? jailCommand(jail.kind, { root: jail.root, ...(jail.scratch ? { scratch: jail.scratch, cwd } : {}), deny: jail.deny, allowRead: toolchainDirs(), processes: jail.processes ?? true, limits: { cpuSeconds: Math.ceil(timeoutMs / 1000) + 1, ...jail.limits }, argv }) : { cmd: argv[0], args: argv.slice(1) };
  if (!exitHook) {
    exitHook = true;
    process.on("exit", killAllChildren);
  }
  return new Promise((done) => {
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"], ...(opts.argv0 ? { argv0: opts.argv0 } : {}) });
    const pgid = child.pid;
    if (pgid) liveGroups.add(pgid);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let drain: NodeJS.Timeout | undefined;
    const cut = () => {
      if (!pgid) return;
      for (const d of descendants(pgid)) killPid(d, false);
      killPid(pgid, true);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      cut();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      cut();
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d: Buffer) => (stdout = (stdout + d.toString("utf8")).slice(-OUTPUT_LIMIT)));
    child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString("utf8")).slice(-OUTPUT_LIMIT)));
    const finish = (code: number | null, signal: NodeJS.Signals | null, extraErr = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drain) clearTimeout(drain);
      opts.signal?.removeEventListener("abort", onAbort);
      if (pgid) {
        liveGroups.delete(pgid);
        if (!child.stdout.destroyed || !child.stderr.destroyed) cut();
        killPid(pgid, true);
      }
      child.stdout.destroy();
      child.stderr.destroy();
      done({ code, signal, stdout, stderr: stderr + extraErr, timedOut, aborted, ms: Date.now() - started });
    };
    child.on("error", (err) => finish(null, null, `could not start ${cmd}: ${err.message}`));
    child.on("close", (code, signal) => finish(code, signal));
    child.on("exit", (code, signal) => {
      drain = setTimeout(() => finish(code, signal), DRAIN_MS);
    });
  });
}

export { removeTree, sweepStaleWork };

export interface SandboxRunnerOptions {
  /** Directories no sandboxed command may read: the program's verifier, holdout and state, and Kestrel's home. */
  denyPaths: string[];
  /** `auto` picks the best jail this machine has. */
  jail?: JailKind | "auto";
  /** Where execroots are made. Defaults to the OS temp dir. */
  base?: string;
  /** The argv[0] its commands carry, so the guardian can stop one a crash orphaned. */
  processTag?: string;
}

/** Makes one disposable execroot per trajectory. Candidate code runs only inside these. */
export class SandboxRunner {
  readonly jail: JailKind;
  private readonly base: string;

  constructor(private readonly opts: SandboxRunnerOptions) {
    this.jail = !opts.jail || opts.jail === "auto" ? detectJail() : opts.jail;
    this.base = opts.base ?? tmpdir();
  }

  get denyPaths(): string[] {
    return this.opts.denyPaths;
  }

  /** A fresh execroot holding exactly `files`. */
  create(files: FileMap): Sandbox {
    mkdirSync(this.base, { recursive: true });
    const root = realpathSync(mkdtempSync(join(this.base, workPrefix("exec"))));
    const box = new Sandbox(root, this.jail, this.opts.denyPaths, this.opts.processTag);
    try {
      mkdirSync(join(root, SCRATCH_DIR), { mode: 0o700 });
      for (const [rel, data] of files) box.writeFile(rel, data);
    } catch (err) {
      box.dispose();
      throw err;
    }
    return box;
  }
}

export class Sandbox {
  private closed = false;

  constructor(
    readonly root: string,
    readonly jail: JailKind,
    private readonly deny: string[],
    private readonly tag?: string,
  ) {}

  /** The absolute path for `rel`, after refusing anything that could leave the root. */
  private confine(rel: string): string {
    if (this.closed) throw new SandboxEscapeError("the sandbox is closed");
    const problem = artifactPathProblem(rel);
    if (problem) throw new SandboxEscapeError(problem);
    let cur = this.root;
    for (const part of rel.split("/")) {
      cur = join(cur, part);
      let st;
      try {
        st = lstatSync(cur);
      } catch {
        break;
      }
      if (st.isSymbolicLink()) throw new SandboxEscapeError(`symlink refused: ${rel}`);
    }
    const full = join(this.root, rel);
    if (!full.startsWith(this.root + sep)) throw new SandboxEscapeError(`path leaves the root: ${rel}`);
    return full;
  }

  /** Re-checks after the fact that `path` really sits inside the root, which catches a link swapped in after `confine` looked. */
  private stillInside(path: string, rel: string): void {
    let at: string;
    try {
      at = realpathSync(path);
    } catch {
      throw new SandboxEscapeError(`${rel} moved while it was being used`);
    }
    if (at !== this.root && !at.startsWith(this.root + sep)) throw new SandboxEscapeError(`${rel} resolves outside the root`);
  }

  private open(full: string, rel: string, flags: number): number {
    try {
      return openSync(full, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ELOOP") throw new SandboxEscapeError(`symlink refused: ${rel}`);
      throw err;
    }
  }

  /** Creates the directories above `full` one at a time, checking before each that the one beneath it is still inside the root. */
  private makeParents(full: string, rel: string): void {
    const missing: string[] = [];
    for (let dir = dirname(full); dir !== this.root; dir = dirname(dir)) {
      if (!dir.startsWith(this.root + sep)) throw new SandboxEscapeError(`path leaves the root: ${rel}`);
      missing.unshift(dir);
    }
    for (const dir of missing) {
      this.stillInside(dirname(dir), rel);
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    this.stillInside(dirname(full), rel);
  }

  readFile(rel: string): Buffer {
    const full = this.confine(rel);
    const fd = this.open(full, rel, constants.O_RDONLY);
    try {
      this.stillInside(full, rel);
      if (!fstatSync(fd).isFile()) throw new SandboxEscapeError(`${rel} is not a regular file`);
      return readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  writeFile(rel: string, data: Buffer | string): void {
    const full = this.confine(rel);
    this.makeParents(full, rel);
    const fd = this.open(full, rel, constants.O_WRONLY | constants.O_CREAT);
    try {
      this.stillInside(full, rel);
      if (!fstatSync(fd).isFile()) throw new SandboxEscapeError(`${rel} is not a regular file`);
      ftruncateSync(fd, 0);
      const buf = typeof data === "string" ? Buffer.from(data) : data;
      for (let at = 0; at < buf.length; ) at += writeSync(fd, buf, at);
      if (typeof data !== "string") fchmodSync(fd, modeOf(data));
    } finally {
      closeSync(fd);
    }
  }

  deleteFile(rel: string): void {
    const full = this.confine(rel);
    this.stillInside(dirname(full), rel);
    unlinkSync(full);
  }

  /** Everything in the root except the scratch dir. Throws when a command left a symlink or a special file behind. */
  snapshot(): FileMap {
    return readTree(this.root, new Set([SCRATCH_DIR]));
  }

  list(): string[] {
    return [...this.snapshot().keys()].sort();
  }

  exec(argv: string[], opts: ExecOptions): Promise<ExecResult> {
    if (this.closed) return Promise.reject(new SandboxEscapeError("the sandbox is closed"));
    const jail = this.jail !== "none" && opts.jailed !== false ? { kind: this.jail, root: this.root, deny: this.deny, limits: opts.limits } : null;
    const env = strippedEnv(this.root, opts.env);
    return execLimited(argv, opts.cwd ?? this.root, env, opts.timeoutMs, jail, { signal: opts.signal, argv0: this.tag });
  }

  /**
   * Runs a worker's own code beside its files. The files are read-only to it, what it writes goes to a scratch folder that is
   * removed when it ends, and it is one process that can start no other, so nothing it does can reach the candidate or outlive
   * the call. Host paths are taken out of what it printed, because a model reads that. Refused where there is no jail.
   */
  async probe(p: Probe, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult> {
    if (this.closed) throw new SandboxEscapeError("the sandbox is closed");
    if (this.jail === "none") throw new SandboxEscapeError("this machine has no jail, so code cannot be run here");
    const scratch = realpathSync(mkdtempSync(join(dirname(this.root), workPrefix("exec"))));
    try {
      mkdirSync(join(scratch, SCRATCH_DIR), { mode: 0o700 });
      const jail: ExecJail = { kind: this.jail, root: this.root, scratch, processes: false, deny: this.deny, limits: { memoryMb: PROBE_MEMORY_MB } };
      const out = await execLimited(PROBE_ARGV[p.language](p.code), this.root, jailedEnv(scratch), opts.timeoutMs, jail, { signal: opts.signal, argv0: this.tag });
      const home = homedir();
      const clean = (text: string) => (home === sep ? text : text.replaceAll(home, "~")).replaceAll(this.root, ".").replaceAll(scratch, "<scratch>");
      return { ...out, stdout: clean(out.stdout), stderr: clean(out.stderr) };
    } finally {
      removeTree(scratch);
    }
  }

  dispose(): void {
    this.closed = true;
    removeTree(this.root);
  }
}
