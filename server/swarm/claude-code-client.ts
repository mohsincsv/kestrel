import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ModelReply, type ModelRequest, ModelCallError, ModelUnavailableError } from "./model-cascade.js";

/** What Claude Code writes to its cache is kept for an hour, which costs twice the plain input price. */
export const CACHE_WRITE_RATE = 2;
const CACHE_READ_RATE = 0.1;
/** How long an answer about the sign-in is trusted. A signed-out one is asked again sooner, so signing in shows up quickly. */
const SIGNED_IN_MS = 60_000;
const SIGNED_OUT_MS = 5_000;
const KILL_GRACE_MS = 2_000;
const SYSTEM = "You improve small programs. Think briefly, then answer in exactly the format the request asks for.";

export interface ClaudeCodeOptions {
  binary: () => string | null;
  /** A Claude model's list price per million tokens for a request of `inputTokens`, or null for a model nobody lists. */
  rates: (model: string, inputTokens: number) => { input: number; output: number } | null;
  /** The argv[0] each process carries, so the guardian can reap one that Kestrel left behind. */
  processTag?: string;
}

interface Used {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

type Json = Record<string, unknown>;
const record = (v: unknown): Json => (typeof v === "object" && v !== null ? (v as Json) : {});
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** The owner's own sign-in answers: a key or a session this process happens to hold must not. */
function ownerEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => name === "CLAUDE_CONFIG_DIR" || !/^(ANTHROPIC_|CLAUDE|KESTREL_)/.test(name));
  return { ...Object.fromEntries(kept), DISABLE_AUTOUPDATER: "1", ...extra };
}

/**
 * Completions on the owner's Claude subscription, through the official Claude Code app signed in as them. Kestrel never sees
 * the login. Each call is one process with no tools, no settings, no project files and an empty folder to stand in.
 */
export class ClaudeCodeClient {
  private signedIn: boolean | null = null;
  private askedAt = 0;
  private asking: Promise<void> | null = null;

  constructor(private readonly opts: ClaudeCodeOptions) {}

  /** Whether a call to `model` could be answered, as far as is known. Unknown counts as yes: the call itself will tell. */
  offers(model: string): boolean {
    return this.opts.binary() !== null && this.signedIn !== false && this.opts.rates(model, 0) !== null;
  }

  /** Asks Claude Code whether it is signed in, unless it said so recently. */
  refresh(force = false): Promise<void> {
    const trusted = this.signedIn === null ? 0 : this.signedIn ? SIGNED_IN_MS : SIGNED_OUT_MS;
    if (this.asking) return this.asking;
    if (!force && Date.now() - this.askedAt < trusted) return Promise.resolve();
    this.asking = this.askSignedIn().then((yes) => {
      this.signedIn = yes;
      this.askedAt = Date.now();
      this.asking = null;
    });
    return this.asking;
  }

  private askSignedIn(): Promise<boolean | null> {
    const bin = this.opts.binary();
    if (!bin) return Promise.resolve(false);
    return new Promise((resolve) => {
      // It exits with an error when signed out and still prints its answer. No readable answer means nothing is known.
      execFile(bin, ["auth", "status"], { env: ownerEnv(), timeout: 8_000 }, (_err, stdout) => {
        try {
          resolve(record(JSON.parse(String(stdout))).loggedIn === true);
        } catch {
          resolve(null);
        }
      });
    });
  }

  private costOf(model: string, u: Used): number {
    const rate = this.opts.rates(model, u.input + u.cacheWrite + u.cacheRead);
    if (!rate) return 0;
    return ((u.input + u.cacheWrite * CACHE_WRITE_RATE + u.cacheRead * CACHE_READ_RATE) * rate.input + u.output * rate.output) / 1_000_000;
  }

  async complete(model: string, req: ModelRequest): Promise<ModelReply> {
    const bin = this.opts.binary();
    if (!bin) throw new ModelUnavailableError("Claude Code is not installed");
    if (req.signal?.aborted) throw new ModelCallError("the call was aborted", { inputTokens: 0, outputTokens: 0 });
    const cwd = mkdtempSync(join(tmpdir(), "kestrel-claude-"));
    try {
      const child = spawn(
        bin,
        ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--model", model, "--effort", "medium", "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--system-prompt", req.system ?? SYSTEM],
        { cwd, env: ownerEnv({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(req.maxTokens) }), stdio: ["pipe", "pipe", "pipe"], ...(this.opts.processTag ? { argv0: this.opts.processTag } : {}) },
      );
      return await this.read(child, model, req);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  /** Follows one process to its answer. Resolves or rejects only once the process is gone. */
  private read(child: ChildProcess, model: string, req: ModelRequest): Promise<ModelReply> {
    return new Promise((resolve, reject) => {
      const used: Used = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
      let text = "";
      let started = false;
      let cut = false;
      let aborted = false;
      let rejected: Json | null = null;
      let result: Json | null = null;
      let errors = "";
      let buffer = "";
      let killer: NodeJS.Timeout | undefined;

      const end = () => {
        child.kill("SIGTERM");
        killer ??= setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      };
      const onAbort = () => {
        aborted = true;
        end();
      };
      req.signal?.addEventListener("abort", onAbort, { once: true });

      const onLine = (line: string) => {
        if (cut || !line.trim()) return;
        let o: Json;
        try {
          o = record(JSON.parse(line));
        } catch {
          return;
        }
        if (o.type === "rate_limit_event") {
          const info = record(o.rate_limit_info);
          rejected = info.status === "rejected" ? info : null;
        } else if (o.type === "result") {
          result = o;
        } else if (o.type === "stream_event") {
          const e = record(o.event);
          if (e.type === "message_start") {
            const u = record(record(e.message).usage);
            started = true;
            text = "";
            used.input += count(u.input_tokens);
            used.cacheWrite += count(u.cache_creation_input_tokens);
            used.cacheRead += count(u.cache_read_input_tokens);
          } else if (e.type === "content_block_delta") {
            const d = record(e.delta);
            if (d.type === "text_delta" && typeof d.text === "string") text += d.text;
          } else if (e.type === "message_delta") {
            used.output += count(record(e.usage).output_tokens);
            // Claude Code answers a reply that hit the limit by asking for more, up to three times. The limit is the owner's, so it ends here.
            if (record(e.delta).stop_reason === "max_tokens") {
              cut = true;
              end();
            }
          }
        }
      };
      child.stdout!.setEncoding("utf8").on("data", (d: string) => {
        buffer += d;
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) onLine(line);
      });
      child.stderr!.setEncoding("utf8").on("data", (d: string) => (errors = (errors + d).slice(-2_000)));
      child.stdin!.on("error", () => {});
      child.stdin!.end(req.prompt);

      const settle = async (failure?: string): Promise<ModelReply> => {
        const usage = { inputTokens: used.input + used.cacheWrite + used.cacheRead, outputTokens: used.output, costUsd: this.costOf(model, used) };
        // How much an unfinished answer used is not known, so the ledger charges its whole reservation.
        if (aborted) throw new ModelCallError("the call was aborted", started ? undefined : usage);
        if (cut) return { text, ...usage, model };
        const total = count(result?.total_cost_usd);
        const billed = total > 0 ? { ...usage, costUsd: total } : usage;
        if (result && result.is_error !== true) return { text: text || String(result.result ?? ""), ...billed, model };
        if (rejected) throw new ModelUnavailableError(limitText(rejected), billed);
        await this.refresh(true);
        if (this.signedIn === false) throw new ModelUnavailableError("Claude Code is signed out. Sign in from Settings, Providers", billed);
        const why = failure ?? (result ? String(result.result || result.subtype || "it gave no reason") : errors.trim().split("\n").at(-1) || "it ended without an answer");
        throw new ModelCallError(`Claude Code failed: ${why.slice(0, 300)}`, started && !result ? undefined : billed);
      };
      const finish = (failure?: string) => {
        if (killer) clearTimeout(killer);
        req.signal?.removeEventListener("abort", onAbort);
        if (buffer) onLine(buffer);
        settle(failure).then(resolve, reject);
      };
      let over = false;
      const once = (failure?: string) => {
        if (over) return;
        over = true;
        finish(failure);
      };
      child.once("error", (err) => once(err.message));
      child.once("close", () => once());
    });
  }
}

function limitText(info: Json): string {
  const at = count(info.resetsAt);
  const when = at ? `. It resets at ${new Date(at * 1000).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : "";
  return `your Claude plan's limit is reached${when}`;
}
