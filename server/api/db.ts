import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KESTREL_HOME } from "../engine/crew.js";

// One entry per schema version; PRAGMA user_version records how many have run.
const MIGRATIONS = [
  `
  CREATE TABLE channels (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    name TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'public' CHECK (kind IN ('public', 'private')),
    is_general INTEGER NOT NULL DEFAULT 0,
    archived_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (workspace_id, name)
  );
  CREATE UNIQUE INDEX channels_one_general ON channels (workspace_id) WHERE is_general = 1;

  CREATE TABLE channel_members (
    channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (channel_id, agent_id)
  );

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('channel', 'issue')),
    subject_id TEXT NOT NULL,
    parent_id TEXT REFERENCES messages (id),
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent')),
    actor_id TEXT NOT NULL,
    body TEXT NOT NULL,
    mentions_json TEXT NOT NULL DEFAULT '[]',
    resolved_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX messages_subject ON messages (subject_kind, subject_id, parent_id);
  CREATE INDEX messages_parent ON messages (parent_id);
  CREATE INDEX messages_workspace ON messages (workspace_id);

  CREATE TABLE deliveries (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES messages (id),
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('listen', 'reply')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
    not_before TEXT NOT NULL,
    depth INTEGER NOT NULL,
    ancestry_json TEXT NOT NULL DEFAULT '[]',
    session_id TEXT NOT NULL,
    response_message_id TEXT REFERENCES messages (id),
    decision TEXT CHECK (decision IN ('silent', 'react', 'reply', 'join')),
    reason TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (message_id, agent_id, kind)
  );
  CREATE INDEX deliveries_due ON deliveries (status, not_before);

  CREATE TABLE reactions (
    message_id TEXT NOT NULL REFERENCES messages (id),
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent')),
    actor_id TEXT NOT NULL,
    emoji TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (message_id, actor_id, emoji)
  );

  CREATE TABLE issue_projects (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (workspace_id, key)
  );

  CREATE TABLE issues (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled')),
    assignee_id TEXT,
    project_id TEXT REFERENCES issue_projects (id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_id, key)
  );
  `,
  // U9: trigger deliveries. trigger_json is the TriggerWake; wake_key ('<trigger>:<key or message id>') keeps one
  // wake per agent and key, and stays '' for listen and reply rows so their uniqueness is unchanged.
  `
  ALTER TABLE deliveries RENAME TO deliveries_v1;
  CREATE TABLE deliveries (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES messages (id),
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('listen', 'reply', 'trigger')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
    not_before TEXT NOT NULL,
    depth INTEGER NOT NULL,
    ancestry_json TEXT NOT NULL DEFAULT '[]',
    session_id TEXT NOT NULL,
    response_message_id TEXT REFERENCES messages (id),
    decision TEXT CHECK (decision IN ('silent', 'react', 'reply', 'join')),
    reason TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    trigger_json TEXT,
    wake_key TEXT NOT NULL DEFAULT '',
    UNIQUE (message_id, agent_id, kind, wake_key)
  );
  INSERT INTO deliveries (id, message_id, agent_id, kind, status, not_before, depth, ancestry_json, session_id, response_message_id, decision, reason, attempts, error, created_at, updated_at)
    SELECT id, message_id, agent_id, kind, status, not_before, depth, ancestry_json, session_id, response_message_id, decision, reason, attempts, error, created_at, updated_at FROM deliveries_v1 ORDER BY rowid;
  DROP TABLE deliveries_v1;
  CREATE INDEX deliveries_due ON deliveries (status, not_before);
  CREATE UNIQUE INDEX deliveries_one_wake ON deliveries (agent_id, wake_key) WHERE kind = 'trigger';
  `,
];

function openDb(file: string): DatabaseSync {
  mkdirSync(KESTREL_HOME, { recursive: true, mode: 0o700 });
  const handle = new DatabaseSync(file);
  handle.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  const { user_version: version } = handle.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let v = version; v < MIGRATIONS.length; v++) {
    handle.exec("BEGIN IMMEDIATE");
    try {
      handle.exec(MIGRATIONS[v]);
      handle.exec(`PRAGMA user_version = ${v + 1}`);
      handle.exec("COMMIT");
    } catch (err) {
      handle.exec("ROLLBACK");
      throw err;
    }
  }
  return handle;
}

export const db = openDb(join(KESTREL_HOME, "kestrel.db"));

/** Runs `fn` in one transaction; nested calls join the outer one. */
export function transaction<T>(fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export const now = (): string => new Date().toISOString();

export const newId = (prefix: string): string => `${prefix}-${randomUUID()}`;

/** An error whose status the HTTP layer returns as is. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
