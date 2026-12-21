import type { ActorKind, SubjectKind } from "./types.js";

/** A trigger's folder name: what `TRIGGER.md` lives under and what a wake names. */
export const TRIGGER_NAME = /^[a-z0-9][a-z0-9-]{0,79}$/;

// Wire shapes of agent triggers. The events are what a trigger's `check.js` sees,
// so they keep snake_case field names, so a check written against them reads them unchanged.

/** One new message, as kestrel-api's trigger feed and `ctx.unanswered` return it. */
export interface TriggerMessageEvent {
  type: "message";
  id: string;
  /** Position in kestrel-api's message table; the feed's cursor. */
  seq: number;
  workspace_id: string;
  surface: SubjectKind;
  /** The channel's id (or the issue's). */
  subject_id: string;
  /** The channel's name, for checks that match on it. */
  channel: string | null;
  parent_id: string | null;
  actor_kind: ActorKind;
  actor_id: string;
  body: string;
  mentions: string[];
  created_at: string;
}

export interface TriggerTickEvent {
  type: "tick";
  at: string;
}

export type TriggerEvent = TriggerMessageEvent | TriggerTickEvent;

/** `GET /api/triggers/feed?after=<seq>`: messages after the cursor, oldest first. Without `after`, no events and the newest cursor. */
export interface TriggerFeed {
  events: TriggerMessageEvent[];
  cursor: number;
}

/** `POST /api/triggers/wake`, sent by the bridge's trigger runner once a check asks to wake its agent. */
export interface WakeRequest {
  workspaceId: string;
  agentId: string;
  trigger: string;
  surface: string;
  /** A channel id or name. */
  subjectId: string;
  /** The message to point at; without one, the channel's newest top-level message. */
  messageId?: string;
  reason: string;
  replyIn?: "thread" | "channel";
  key?: string;
}

export type WakeAnswer = { queued: true; deliveryId: string } | { queued: false; reason: string };

// The Heartbeat tab: what the bridge's trigger routes show and accept.

/** One line of the runner's `log.jsonl`: a decision that did something. A check that stayed asleep is not logged. */
export interface TriggerLogEntry {
  at: string;
  workspace: string;
  agent: string;
  trigger: string;
  /** `tick`, `message:<id>`, or `load` for a trigger folder the runner refused. */
  event: string;
  result: "wake" | "wake-declined" | "over-budget" | "error" | "invalid";
  detail?: string;
  error?: string;
  ms?: number;
  logs?: string[];
}

/** What TRIGGER.md says, once it parsed. */
export interface TriggerSettings {
  on: ("tick" | "message")[];
  everyMs: number;
  enabled: boolean;
  includeSelf: boolean;
  maxWakesPerHour: number;
  description: string;
}

/** A trigger folder as one agent's Heartbeat tab lists it. Exactly one of `settings` and `refused` is set. */
export interface TriggerView {
  agentId: string;
  name: string;
  hasMeta: boolean;
  hasCheck: boolean;
  /** The newer modification time of the two files. */
  modifiedAt: string | null;
  settings: TriggerSettings | null;
  /** Why the runner will not run it. */
  refused: string | null;
  /** What the runner has done with it; null until its first run. */
  runner: {
    wakesThisHour: number;
    runs: number;
    errors: number;
    consecutiveErrors: number;
    /** Five errors in a row on these exact files: the runner skips it until either file changes. */
    paused: boolean;
    lastTickAt: string | null;
  } | null;
  /** Its newest line in log.jsonl. */
  last: TriggerLogEntry | null;
}

/** `GET /api/workspaces/:id/triggers?agent=`: one agent's triggers and its recent decisions, newest first. */
export interface TriggersPage {
  triggers: TriggerView[];
  log: TriggerLogEntry[];
  /** False when this Kestrel runs with KESTREL_TRIGGERS=0: the files are kept but nothing runs them. */
  runnerOn: boolean;
}

/** A trigger's two files, as the editor reads them; null for a file the folder lacks. */
export interface TriggerFiles {
  meta: string | null;
  check: string | null;
}

/** The most either file may hold. */
export const TRIGGER_FILE_MAX_BYTES = 256 * 1024;
