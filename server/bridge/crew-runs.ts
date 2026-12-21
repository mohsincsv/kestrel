import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CrewRun, CrewRunStatus, EffortLevel, SessionRecord } from "../../shared/types.js";
import { KESTREL_HOME } from "../engine/crew.js";
import { outputsDir, saveOutput } from "./extensions/output-store.js";
import type { PiManagerPool } from "./pool.js";
import { resumeInfo } from "./projections.js";

// Crew work: one record per specialist run or task, kept on disk as the
// system of record, and the runner that drives a record's session from queued to its end.

const RUNS_DIR = join(KESTREL_HOME, "runs");
/** The Claude Code engine keeps per-chat files in runs/ too, so only these names are run records. */
const RECORD_FILE = /^(run|task)-[0-9a-f]{8}\.json$/;
const PREVIEW_CHARS = 220;
export const INTERRUPTED = "Interrupted: Kestrel restarted before this run finished.";

/** The legal moves of a run's status. Anything else leaves the record as it is, so repeating a move is harmless. */
const NEXT: Record<CrewRunStatus, readonly CrewRunStatus[]> = {
  queued: ["running", "stopped", "skipped", "failed"],
  running: ["completed", "failed", "stopped"],
  completed: [],
  failed: [],
  stopped: [],
  skipped: [],
};

export const isActive = (r: CrewRun) => r.status === "queued" || r.status === "running";
export const newRunId = (prefix: "run" | "task") => `${prefix}-${randomBytes(4).toString("hex")}`;
export const preview = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS);
const now = () => new Date().toISOString();

const runFile = (id: string) => join(RUNS_DIR, `${id}.json`);

export function readRun(id: string): CrewRun | null {
  if (!RECORD_FILE.test(`${id}.json`)) return null;
  try {
    return JSON.parse(readFileSync(runFile(id), "utf8")) as CrewRun;
  } catch {
    return null;
  }
}

function writeRun(run: CrewRun): CrewRun {
  mkdirSync(RUNS_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${runFile(run.id)}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(run, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, runFile(run.id));
  return run;
}

/** Every run record, oldest first. */
export function listRuns(pred: (r: CrewRun) => boolean = () => true): CrewRun[] {
  if (!existsSync(RUNS_DIR)) return [];
  return readdirSync(RUNS_DIR)
    .filter((f) => RECORD_FILE.test(f))
    .flatMap((f) => readRun(f.slice(0, -5)) ?? [])
    .filter(pred)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function createRun<R extends CrewRun>(run: R): R {
  writeRun(run);
  return run;
}

/** Moves a run to `to` with `patch` applied when the move is legal; returns the record as it now stands either way. */
export function transition(id: string, to: CrewRunStatus, patch: Partial<CrewRun> = {}): CrewRun {
  const run = readRun(id);
  if (!run) throw new Error(`No run ${id}`);
  if (!NEXT[run.status].includes(to)) return run;
  return writeRun({ ...run, ...patch, status: to } as CrewRun);
}

/** The whole output of a settled run, from the workspace output store. */
export function readOutput(run: CrewRun): string {
  if (!run.outputRef) return "";
  try {
    return readFileSync(join(outputsDir(run.workspaceId), `${run.outputRef}.txt`), "utf8");
  } catch {
    return "";
  }
}

/** Run once when the bridge starts: every queued or running record died with the old process. */
export function markInterruptedCrewRuns(): void {
  for (const run of listRuns(isActive)) transition(run.id, "failed", { endedAt: now(), error: INTERRUPTED });
}

export interface Settled {
  run: CrewRun;
  /** The session's final reply (empty when it gave none). */
  text: string;
}

/** Runs that are starting or running in this process, so `stop` can wait for the one it aborted to settle. */
const settling = new Map<string, Promise<Settled>>();

/**
 * Drives a queued run to its end: opens or resumes `session`, appends `entry` to its file, sends `brief`,
 * waits until the session is idle, saves the reply to the output store and settles the record. Never rejects.
 */
export function startRun(pool: PiManagerPool, runId: string, session: SessionRecord, effort: EffortLevel, brief: string, entry?: { type: string; data: unknown }): Promise<Settled> {
  const done = execute(pool, runId, session, effort, brief, entry).finally(() => settling.delete(runId));
  settling.set(runId, done);
  return done;
}

async function execute(pool: PiManagerPool, runId: string, session: SessionRecord, effort: EffortLevel, brief: string, entry?: { type: string; data: unknown }): Promise<Settled> {
  const started = transition(runId, "running", { startedAt: now(), brief });
  if (started.status !== "running") return { run: started, text: "" };
  try {
    const manager = await pool.get(resumeInfo(session.id)?.record ?? session, effort);
    // A stop that arrived while the session was opening has already settled the record.
    if (readRun(runId)?.status !== "running") return { run: readRun(runId)!, text: "" };
    if (manager.running) throw new Error(`Session ${session.id} is still busy with earlier work.`);
    if (entry) manager.appendEntry(entry.type, entry.data);
    await manager.send(brief, "prompt", { tier: started.modelTier });
    const outcome = await manager.idle();
    const outputRef = outcome.text
      ? saveOutput(started.workspaceId, outcome.text, { tool: started.kind === "task" ? "tasks" : "agents", input: { agent: started.agentId, brief }, session_id: started.sessionId, run_id: runId })
      : undefined;
    const run = transition(runId, outcome.status, { endedAt: now(), preview: preview(outcome.text), outputRef, error: outcome.error });
    return { run, text: outcome.text };
  } catch (err) {
    return { run: transition(runId, "failed", { endedAt: now(), error: err instanceof Error ? err.message : String(err) }), text: "" };
  }
}

/** Stops a queued or running run and resolves once it has settled. */
export async function stopRun(pool: PiManagerPool, id: string): Promise<CrewRun | null> {
  const run = readRun(id);
  if (!run || !isActive(run)) return run;
  const manager = pool.peek(run.sessionId);
  const done = settling.get(id);
  if (run.status === "running" && manager?.running && done) {
    await manager.abort();
    return (await done).run;
  }
  return transition(id, "stopped", { endedAt: now() });
}

/** Steers or queues a message into a running run's session. False when the run is not running here. */
export async function messageRun(pool: PiManagerPool, run: CrewRun, text: string, mode: "steer" | "followUp"): Promise<boolean> {
  const manager = pool.peek(run.sessionId);
  if (run.status !== "running" || !manager?.running) return false;
  await manager.send(text, mode);
  return true;
}
