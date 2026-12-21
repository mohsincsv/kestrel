import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatMessage, ChatSession, EffortLevel, Goal, ModelTier, PendingQuestion, RunProjection, SessionRecord } from "../../shared/types.js";
import { KESTREL_HOME } from "../engine/crew.js";
import { getChat, getWorkspace, saveChat } from "../store.js";

// Where each session's projection (the rows the UI renders) lives. Chats keep theirs in chats/<id>.json,
// where the sidebar lists them; every other kind writes projections/<id>.json, which also holds its
// SessionRecord so an evicted session can be resumed by id alone.

/** The fields PiManager and the tools write. ChatSession and RunProjection both carry them. */
export interface Projection {
  title: string;
  modelTier: ModelTier;
  effort: EffortLevel;
  messages: ChatMessage[];
  sessionFile?: string | null;
  goal?: Goal | null;
  pendingQuestion?: PendingQuestion | null;
  updatedAt: string;
}

export interface ProjectionStore {
  /** Writes an empty projection for a new session; leaves an existing one alone. */
  ensure(record: SessionRecord, effort: EffortLevel): void;
  read(id: string): Projection | null;
  /** Re-reads, applies `fn` and writes back synchronously, so concurrent writers in this process never interleave. */
  update(id: string, fn: (p: Projection) => void): Projection | null;
}

const now = () => new Date().toISOString();

export const chatProjections: ProjectionStore = {
  ensure: () => {},
  read: (id) => getChat(id),
  update(id, fn) {
    const chat = getChat(id);
    if (!chat) return null;
    fn(chat);
    chat.updatedAt = now();
    return saveChat(chat);
  },
};

const RUNS_DIR = join(KESTREL_HOME, "projections");
const runFile = (id: string) => join(RUNS_DIR, `${id.replace(/[^a-zA-Z0-9_-]/g, "")}.json`);

export function readRunProjection(id: string): RunProjection | null {
  try {
    return JSON.parse(readFileSync(runFile(id), "utf8")) as RunProjection;
  } catch {
    return null;
  }
}

function writeRunProjection(p: RunProjection): RunProjection {
  mkdirSync(RUNS_DIR, { recursive: true, mode: 0o700 });
  const file = runFile(p.record.id);
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(p, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return p;
}

/** Deletes a non-chat session's projection, for sessions that leave nothing worth keeping. */
export function removeRunProjection(id: string): void {
  rmSync(runFile(id), { force: true });
}

export const runProjections: ProjectionStore = {
  ensure(record, effort) {
    if (existsSync(runFile(record.id))) return;
    const at = now();
    writeRunProjection({ record, title: "New chat", modelTier: record.tier, effort, messages: [], sessionFile: record.sessionFile ?? null, createdAt: at, updatedAt: at });
  },
  read: readRunProjection,
  update(id, fn) {
    const p = readRunProjection(id);
    if (!p) return null;
    fn(p);
    p.updatedAt = now();
    return writeRunProjection(p);
  },
};

export function chatRecord(chat: ChatSession, cwd: string): SessionRecord {
  return {
    id: chat.id,
    kind: "chat",
    agentId: "main",
    workspaceId: chat.workspaceId,
    cwd,
    sessionFile: chat.sessionFile ?? undefined,
    tier: chat.modelTier,
    createdAt: chat.createdAt,
  };
}

/** Any session's projection by id, in the RunProjection shape. Claude Code chats have no pi session, so they are left out. */
export function runView(id: string): RunProjection | null {
  const chat = getChat(id);
  if (chat) {
    const ws = getWorkspace(chat.workspaceId);
    if (chat.engine !== "pi" || !ws) return null;
    const { title, modelTier, effort, messages, goal, pendingQuestion, createdAt, updatedAt } = chat;
    return { record: chatRecord(chat, ws.path), title, modelTier, effort, messages, sessionFile: chat.sessionFile ?? null, goal, pendingQuestion, createdAt, updatedAt };
  }
  return readRunProjection(id);
}

/** What the pool needs to resume a session it no longer holds: its record and thinking level. */
export function resumeInfo(id: string): { record: SessionRecord; effort: EffortLevel } | null {
  const view = runView(id);
  if (!view) return null;
  return { record: { ...view.record, tier: view.modelTier, sessionFile: view.sessionFile ?? undefined }, effort: view.effort };
}

const INTERRUPTED = "Interrupted: Kestrel restarted before this reply finished.";

/** A reply that never reached run_end has no usage, error or aborted mark. Also drops ask_user cards whose tool call died with the process. */
function markInterrupted(p: Projection): boolean {
  let changed = false;
  const last = [...p.messages].reverse().find((m) => m.role === "assistant");
  if (last && !last.usage && !last.error && !last.aborted) {
    last.error = INTERRUPTED;
    for (const t of last.tools ?? []) if (t.status === "running") t.status = "error";
    changed = true;
  }
  if (p.pendingQuestion && "toolCallId" in p.pendingQuestion) {
    p.pendingQuestion = null;
    changed = true;
  }
  return changed;
}

/** Run once when the bridge starts, before any session exists: every pi run that was live died with the old process. */
export function markInterruptedRuns(): void {
  const ids = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : []);
  for (const id of ids(join(KESTREL_HOME, "chats"))) {
    const chat = getChat(id);
    if (chat?.engine === "pi" && markInterrupted(chat)) saveChat(chat);
  }
  for (const id of ids(RUNS_DIR)) {
    const p = readRunProjection(id);
    if (p && markInterrupted(p)) writeRunProjection(p);
  }
}
