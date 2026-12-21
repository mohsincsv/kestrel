import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { TriggerEvent, TriggerFeed, TriggerLogEntry, TriggerMessageEvent, WakeAnswer, WakeRequest } from "../../../shared/triggers.js";
import type { Workspace } from "../../../shared/types.js";
import { KESTREL_HOME, readRoster } from "../../engine/crew.js";
import { listWorkspaces } from "../../store.js";
import { createCheckPool, type TriggerStats } from "./check-pool.js";
import { discoverTriggers, type TriggerDefinition, type TriggerEntry } from "./definition.js";

// The trigger runner, in the bridge. Each scan finds the triggers in
// every workspace, reads new channel messages from kestrel-api's feed, runs the checks one at a time in the check
// pool, and asks kestrel-api to wake an agent when a check says so and its hourly budget allows. Everything it keeps
// lives in $KESTREL_HOME/triggers/, outside the workspaces, so an agent's file tools cannot reset its own budget.

/** What the runner keeps per trigger, in <stateDir>/<workspaceId>/<agentId>/<name>.json. */
export interface TriggerState {
  /** The definition version these counters belong to; a new version resets the error streak. */
  version: string;
  /** The check's own memory (ctx.state). */
  state: Record<string, unknown>;
  stats: TriggerStats;
  /** When the last tick ran (epoch ms); 0 means the next scan ticks. */
  lastTickAt: number;
}

type LogEntry = TriggerLogEntry;

type Wake = { kind: "skip" } | { kind: "wake"; request: WakeRequest } | { kind: "error"; error: string };

export interface TriggerRunner {
  /** Forgets a workspace's discovered triggers, so the next scan reads its folders again (after the Heartbeat tab wrote one). */
  refresh(workspaceId: string): void;
  stop(): Promise<void>;
}

export const HOUR_MS = 60 * 60_000;
export const PAUSE_AFTER_ERRORS = 5;
const LOG_ROTATE_BYTES = 2 * 1024 * 1024;
const MAX_REASON = 600;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const safe = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "");
const STATE_DIR = join(KESTREL_HOME, "triggers");
/** The runner's one log; past 2 MiB it becomes `log.1.jsonl`. */
export const TRIGGER_LOG = join(STATE_DIR, "log.jsonl");
export const TRIGGER_LOG_OLD = join(STATE_DIR, "log.1.jsonl");
export const triggerStateFile = (workspaceId: string, agentId: string, name: string) => join(STATE_DIR, safe(workspaceId), agentId, `${name}.json`);

/**
 * What a check's return value asks for. `true` or `{ wake: true }` wakes; anything else stays asleep. A wake points
 * at the message behind a message event unless the result names another place, and a tick's wake must name one.
 */
function wakeFor(def: TriggerDefinition, workspaceId: string, event: TriggerEvent, result: unknown): Wake {
  if (result !== true && !(isObject(result) && result.wake)) return { kind: "skip" };
  const r = isObject(result) ? result : {};
  const message = event.type === "message" ? event : null;
  const surface = text(r.surface) ?? message?.surface;
  const subjectId = text(r.subject_id) ?? message?.subject_id;
  if (!surface || !subjectId) return { kind: "error", error: "a wake needs surface and subject_id when the event is not a message" };
  if (r.reply_in !== undefined && r.reply_in !== "thread" && r.reply_in !== "channel") return { kind: "error", error: `reply_in must be "thread" or "channel"` };
  return {
    kind: "wake",
    request: {
      workspaceId,
      agentId: def.agentId,
      trigger: def.name,
      surface,
      subjectId,
      messageId: text(r.message_id) ?? message?.id,
      reason: (text(r.reason) ?? (def.description || def.name)).slice(0, MAX_REASON),
      replyIn: r.reply_in,
      key: text(r.key)?.slice(0, 200),
    },
  };
}

/** Starts the bridge's runner. `KESTREL_TRIGGERS=0` turns triggers off; `KESTREL_TRIGGER_TICK_MS` sets the scan interval (tests). */
export function startTriggerRunner(): TriggerRunner | null {
  if (process.env.KESTREL_TRIGGERS === "0") return null;
  const apiUrl = (process.env.KESTREL_API_URL || `http://127.0.0.1:${process.env.KESTREL_PORT || 4177}`).replace(/\/+$/, "");
  const stateDir = STATE_DIR;
  const tickEnv = Number(process.env.KESTREL_TRIGGER_TICK_MS);
  const tickMs = Number.isFinite(tickEnv) && tickEnv > 0 ? tickEnv : 10_000;
  const pool = createCheckPool();
  const scanTtl = Math.min(30_000, 3 * tickMs);
  const discovered = new Map<string, { at: number; entries: TriggerEntry[] }>();
  const states = new Map<string, TriggerState>();
  const reported = new Set<string>();
  const cursorFile = join(stateDir, "cursor.json");
  const logFile = TRIGGER_LOG;
  let cursor = readCursor();
  let lastFeedError = "";

  function readCursor(): number | null {
    try {
      const { seq } = JSON.parse(readFileSync(cursorFile, "utf8")) as { seq: unknown };
      return typeof seq === "number" ? seq : null;
    } catch {
      return null;
    }
  }

  function writeJson(file: string, value: unknown): void {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    renameSync(tmp, file);
  }

  function log(entry: LogEntry): void {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try {
      if (statSync(logFile).size > LOG_ROTATE_BYTES) renameSync(logFile, TRIGGER_LOG_OLD);
    } catch {
      // no log yet
    }
    appendFileSync(logFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }

  const stateFile = (ws: Workspace, def: TriggerDefinition) => triggerStateFile(ws.id, def.agentId, def.name);

  function stateOf(ws: Workspace, def: TriggerDefinition): TriggerState {
    const file = stateFile(ws, def);
    let st = states.get(file);
    if (!st) {
      try {
        st = JSON.parse(readFileSync(file, "utf8")) as TriggerState;
      } catch {
        st = { version: "", state: {}, stats: { runs: 0, wakes: 0, errors: 0, consecutiveErrors: 0, wakeTimes: [] }, lastTickAt: 0 };
      }
      states.set(file, st);
    }
    return st;
  }

  function entriesOf(ws: Workspace, crew: ReadonlySet<string>): TriggerEntry[] {
    const hit = discovered.get(ws.id);
    if (hit && Date.now() - hit.at < scanTtl) return hit.entries;
    const entries = discoverTriggers(ws.path, crew);
    discovered.set(ws.id, { at: Date.now(), entries });
    for (const e of entries) {
      if (e.ok) continue;
      const key = `${ws.id}/${e.agentId}/${e.name}@${e.version}`;
      if (reported.has(key)) continue;
      reported.add(key);
      console.warn(`[triggers] ${e.agentId}/${e.name} in ${ws.name} is not running: ${e.reason}`);
      log({ at: new Date().toISOString(), workspace: ws.id, agent: e.agentId, trigger: e.name, event: "load", result: "invalid", error: e.reason });
    }
    return entries;
  }

  /** New messages since the cursor. The cursor is kept on disk, so messages posted while the bridge was down still count. */
  async function readFeed(): Promise<TriggerMessageEvent[]> {
    try {
      const res = await fetch(`${apiUrl}/api/triggers/feed${cursor === null ? "" : `?after=${cursor}`}`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`the trigger feed answered ${res.status}`);
      const feed = (await res.json()) as TriggerFeed;
      if (feed.cursor !== cursor) writeJson(cursorFile, { seq: (cursor = feed.cursor) });
      lastFeedError = "";
      return feed.events;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== lastFeedError) console.warn(`[triggers] could not read new messages: ${message}`);
      lastFeedError = message;
      return [];
    }
  }

  async function postWake(request: WakeRequest): Promise<{ ok: true; answer: WakeAnswer } | { ok: false; error: string; retryable: boolean }> {
    try {
      const res = await fetch(`${apiUrl}/api/triggers/wake`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(10_000),
      });
      const body = await res.text();
      if (!res.ok) return { ok: false, error: `kestrel-api answered ${res.status}: ${body.slice(0, 300)}`, retryable: res.status >= 500 || res.status === 429 };
      const answer = JSON.parse(body) as WakeAnswer;
      if (typeof answer.queued !== "boolean") return { ok: false, error: `kestrel-api sent an unreadable answer: ${body.slice(0, 300)}`, retryable: false };
      return { ok: true, answer };
    } catch (err) {
      return { ok: false, error: `kestrel-api is unreachable: ${err instanceof Error ? err.message : String(err)}`, retryable: true };
    }
  }

  /** Runs one check and acts on it: the budget, the wake, the state file and the log line. */
  async function evaluate(ws: Workspace, def: TriggerDefinition, event: TriggerEvent): Promise<void> {
    const st = stateOf(ws, def);
    const fresh = st.version !== def.version;
    if (!fresh && st.stats.consecutiveErrors >= PAUSE_AFTER_ERRORS) return;
    const stateBefore = JSON.stringify(st.state);
    const at = Date.now();
    const outcome = await pool.run({
      file: def.checkFile,
      version: def.version,
      event,
      agentId: def.agentId,
      workspace: { id: ws.id, path: ws.path },
      now: at,
      state: st.state,
      stats: st.stats,
      apiUrl,
    });
    st.stats.runs += 1;
    let decision: Pick<LogEntry, "result" | "detail" | "error"> | null = null;
    let tickDone = true;
    if (!outcome.ok) {
      st.stats.errors += 1;
      st.stats.consecutiveErrors = fresh ? 1 : st.stats.consecutiveErrors + 1;
      const paused = st.stats.consecutiveErrors >= PAUSE_AFTER_ERRORS;
      decision = { result: "error", error: outcome.error, ...(paused ? { detail: `paused after ${PAUSE_AFTER_ERRORS} errors in a row; edit TRIGGER.md or check.js to run it again` } : {}) };
    } else {
      st.stats.consecutiveErrors = 0;
      if (isObject(outcome.state)) st.state = outcome.state;
      st.stats.wakeTimes = st.stats.wakeTimes.filter((t) => at - t < HOUR_MS);
      const wake = wakeFor(def, ws.id, event, outcome.result);
      if (wake.kind === "error") decision = { result: "error", error: wake.error };
      else if (wake.kind === "wake" && st.stats.wakeTimes.length >= def.maxWakesPerHour) {
        decision = { result: "over-budget", detail: `${st.stats.wakeTimes.length} of ${def.maxWakesPerHour} wakes used in the last hour` };
      } else if (wake.kind === "wake") {
        const sent = await postWake(wake.request);
        if (!sent.ok) {
          decision = { result: "error", error: sent.error };
          // A tick whose wake could not reach kestrel-api stays due, so the next scan tries it again.
          tickDone = !sent.retryable;
        } else if (sent.answer.queued) {
          st.stats.wakes += 1;
          st.stats.wakeTimes.push(at);
          decision = { result: "wake", detail: sent.answer.deliveryId };
        } else decision = { result: "wake-declined", detail: sent.answer.reason };
      }
    }
    st.version = def.version;
    if (event.type === "tick" && tickDone) st.lastTickAt = at;
    if (decision || fresh || event.type === "tick" || JSON.stringify(st.state) !== stateBefore) writeJson(stateFile(ws, def), st);
    if (decision) {
      log({
        at: new Date(at).toISOString(),
        workspace: ws.id,
        agent: def.agentId,
        trigger: def.name,
        event: event.type === "message" ? `message:${event.id}` : "tick",
        ...decision,
        ms: Date.now() - at,
        ...(outcome.logs.length ? { logs: outcome.logs } : {}),
      });
    }
  }

  async function guarded(ws: Workspace, def: TriggerDefinition, event: TriggerEvent): Promise<void> {
    try {
      await evaluate(ws, def, event);
    } catch (err) {
      console.warn(`[triggers] ${def.agentId}/${def.name} in ${ws.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function scan(): Promise<void> {
    const roster = readRoster();
    const crew = new Set([roster.lead.id, ...roster.specialists.map((s) => s.id)]);
    const found = listWorkspaces().map((ws) => ({ ws, defs: entriesOf(ws, crew).flatMap((e) => (e.ok && e.def.enabled ? [e.def] : [])) }));
    let events: TriggerMessageEvent[] = [];
    if (found.some(({ defs }) => defs.some((d) => d.on.includes("message")))) events = await readFeed();
    else if (cursor !== null) {
      // With no message trigger left, forget the cursor, so the next one starts from now instead of replaying history.
      cursor = null;
      writeJson(cursorFile, { seq: null });
    }
    for (const { ws, defs } of found) {
      for (const def of defs) {
        if (def.on.includes("message")) {
          for (const event of events) {
            if (event.workspace_id !== ws.id) continue;
            if (!def.includeSelf && event.actor_kind === "agent" && event.actor_id === def.agentId) continue;
            await guarded(ws, def, event);
          }
        }
        if (def.everyMs && Date.now() - stateOf(ws, def).lastTickAt >= def.everyMs) await guarded(ws, def, { type: "tick", at: new Date().toISOString() });
      }
    }
  }

  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    scan()
      .catch((err) => console.warn(`[triggers] scan failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        busy = false;
      });
  }, tickMs);
  timer.unref();

  return {
    refresh(workspaceId) {
      discovered.delete(workspaceId);
    },
    async stop() {
      clearInterval(timer);
      await pool.close();
    },
  };
}
