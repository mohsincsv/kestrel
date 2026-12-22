import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { PiManagerPool } from "../bridge/pool.js";
import { removeRunProjection } from "../bridge/projections.js";
import type { SessionRecord } from "../../shared/types.js";
import { attachTrajectory, agentPrompt, detachTrajectory, SessionMeter } from "./agent-session.js";
import { type Clock, SystemClock } from "./clock.js";
import type { ModelCascade } from "./model-cascade.js";
import { type WorkerContext, type WorkerDriver, WorkerError } from "./workers.js";

/** Model calls a session may make, and how long it may run in all. The lease is renewed on every call, so the wall clock is the real limit on a slow session. */
export const AGENT_MAX_TURNS = 12;
export const AGENT_WALL_MS = 5 * 60_000;
/** What the tool schema and the provider's wrapping add to a request, for the check that runs before the session opens. */
const TOOL_SCHEMA_BYTES = 4096;

export interface AgentWorkerOptions {
  cascade: ModelCascade;
  pool: Pick<PiManagerPool, "get" | "dispose">;
  /** Kestrel's home. The session's working folder is an empty one beneath it, so no workspace file is ever its cwd. */
  home: string;
  clock?: Clock;
  maxTurns?: number;
  wallMs?: number;
}

const BRIEF = "Make the change now.";

/**
 * A trajectory's worker as a short pi session on the pool. The session has the `candidate` tool and nothing else; the tool acts on
 * the trajectory's execroot through the sandbox. The session ends when the model stops, the turn cap is reached, the lease
 * expires, the owner stops the run or the wall clock runs out, and it never outlives the call.
 */
export class AgentWorker implements WorkerDriver {
  private readonly clock: Clock;
  private readonly maxTurns: number;
  private readonly wallMs: number;
  private readonly cwd: string;

  constructor(private readonly opts: AgentWorkerOptions) {
    this.clock = opts.clock ?? SystemClock;
    this.maxTurns = opts.maxTurns ?? AGENT_MAX_TURNS;
    this.wallMs = opts.wallMs ?? AGENT_WALL_MS;
    this.cwd = join(opts.home, "swarm", "agent-cwd");
  }

  async run(ctx: WorkerContext): Promise<void> {
    const { cascade, pool } = this.opts;
    const { handoff } = ctx;
    const { model } = handoff.brief;
    const prompt = agentPrompt(handoff, this.maxTurns);
    // A session that could not afford even one call never opens.
    cascade.assertAffordable(ctx.runId, "explore", { inputBytes: Buffer.byteLength(prompt) + Buffer.byteLength(BRIEF) + TOOL_SCHEMA_BYTES, maxTokens: cascade.outputLimit(), model });

    const meter = new SessionMeter(cascade, ctx.runId, this.maxTurns, handoff.trajectoryId, model);
    const access = { handoff, sandbox: ctx.sandbox, tries: ctx.tries, signal: ctx.signal, meter, renew: ctx.renew, changes: 0 };
    const id = `traj-${handoff.trajectoryId}-${randomBytes(3).toString("hex")}`;
    mkdirSync(this.cwd, { recursive: true });
    const record: SessionRecord = { id, kind: "trajectory", agentId: "main", workspaceId: "swarm", cwd: this.cwd, tier: cascade.tierFor(ctx.runId, "explore"), ...(model ? { model } : {}), createdAt: new Date().toISOString(), maxOutputTokens: cascade.outputLimit() };
    attachTrajectory(id, access);
    let sessionFile: string | undefined;
    let timedOut = false;
    let stopSession = () => {};
    const onAbort = () => stopSession();
    const wall = this.clock.setTimeout(() => {
      timedOut = true;
      stopSession();
    }, this.wallMs);
    try {
      const manager = await pool.get(record, "low");
      sessionFile = manager.record.sessionFile;
      stopSession = () => void manager.abort();
      if (ctx.signal.aborted || timedOut) stopSession();
      else ctx.signal.addEventListener("abort", onAbort, { once: true });
      if (!ctx.signal.aborted && !timedOut) await manager.send(BRIEF, "prompt");
      const outcome = await manager.idle();
      if (meter.stopped) throw meter.stopped;
      if (ctx.signal.aborted) throw new WorkerError(String(ctx.signal.reason?.message ?? "the lease was lost"));
      if (timedOut) throw new WorkerError(`the session ran past its ${Math.round(this.wallMs / 1000)} s wall clock`);
      if (outcome.status !== "completed") throw new WorkerError(outcome.error ?? `the session ${outcome.status}`);
      if (!access.changes) throw new WorkerError("the session finished without changing any file");
    } finally {
      wall.cancel();
      ctx.signal.removeEventListener("abort", onAbort);
      meter.close();
      await pool.dispose(id).catch((err) => console.error(`[swarm] session ${id} did not close cleanly`, err));
      detachTrajectory(id);
      removeRunProjection(id);
      if (sessionFile) rmSync(sessionFile, { force: true });
    }
  }
}
