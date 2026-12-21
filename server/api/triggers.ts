import type { TriggerFeed, TriggerMessageEvent, WakeAnswer, WakeRequest } from "../../shared/triggers.js";
import type { ActorKind, ConversationMessage, SubjectKind } from "../../shared/types.js";
import { getWorkspace } from "../store.js";
import { ensureGeneral, getMessage, isCrewMember, listChannels, listTopLevel } from "./conversations.js";
import { ApiError, db, transaction } from "./db.js";
import { conversationTurnActive, insertTriggerDelivery, triggerWakesSince } from "./deliveries.js";

// kestrel-api's half of agent triggers: the message feed the bridge's trigger
// runner reads, the unanswered-messages query behind ctx.unanswered, and the wake that becomes a trigger delivery.

const FEED_PAGE = 200;
/** Every trigger of one agent together, per workspace and hour; one trigger alone may wake at most 20 times an hour. */
const MAX_WAKES_PER_AGENT_HOUR = 20;
/** ctx.unanswered looks back this far at most. */
const UNANSWERED_WINDOW_MS = 24 * 60 * 60_000;

interface EventRow {
  seq: number;
  id: string;
  workspace_id: string;
  subject_kind: SubjectKind;
  subject_id: string;
  channel: string | null;
  parent_id: string | null;
  actor_kind: ActorKind;
  actor_id: string;
  body: string;
  mentions_json: string;
  created_at: string;
}

const EVENT_COLUMNS = `m.rowid AS seq, m.id, m.workspace_id, m.subject_kind, m.subject_id, c.name AS channel, m.parent_id,
  m.actor_kind, m.actor_id, m.body, m.mentions_json, m.created_at
  FROM messages m LEFT JOIN channels c ON m.subject_kind = 'channel' AND c.id = m.subject_id`;

function toEvent(row: EventRow): TriggerMessageEvent {
  return {
    type: "message",
    id: row.id,
    seq: row.seq,
    workspace_id: row.workspace_id,
    surface: row.subject_kind,
    subject_id: row.subject_id,
    channel: row.channel,
    parent_id: row.parent_id,
    actor_kind: row.actor_kind,
    actor_id: row.actor_id,
    body: row.body,
    mentions: JSON.parse(row.mentions_json) as string[],
    created_at: row.created_at,
  };
}

/** Messages after `after` (a feed cursor), oldest first. Without a cursor the reader starts from now. */
export function triggerFeed(after: number | null): TriggerFeed {
  if (after === null) {
    const { seq } = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS seq FROM messages").get() as { seq: number };
    return { events: [], cursor: seq };
  }
  const rows = db.prepare(`SELECT ${EVENT_COLUMNS} WHERE m.rowid > ? ORDER BY m.rowid LIMIT ?`).all(after, FEED_PAGE) as unknown as EventRow[];
  return { events: rows.map(toEvent), cursor: rows.at(-1)?.seq ?? after };
}

/** The owner's messages in a workspace that waited at least `minutes` with no agent message after them in their thread. */
export function unanswered(workspaceId: string, minutes: number): TriggerMessageEvent[] {
  const now = Date.now();
  const rows = db
    .prepare(
      `SELECT ${EVENT_COLUMNS}
       WHERE m.workspace_id = ? AND m.actor_kind = 'human' AND m.resolved_at IS NULL AND m.created_at <= ? AND m.created_at > ?
         AND NOT EXISTS (SELECT 1 FROM messages a WHERE a.actor_kind = 'agent' AND COALESCE(a.parent_id, a.id) = COALESCE(m.parent_id, m.id) AND a.rowid > m.rowid)
       ORDER BY m.rowid LIMIT 50`,
    )
    .all(workspaceId, new Date(now - minutes * 60_000).toISOString(), new Date(now - UNANSWERED_WINDOW_MS).toISOString()) as unknown as EventRow[];
  return rows.map(toEvent);
}

function messageOrNull(id: string): ConversationMessage | null {
  try {
    return getMessage(id);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Turns a check's wake into a trigger delivery, or says why not. Only channels can be woken on. Without a message id
 * the wake points at the channel's newest top-level message, so the agent has a thread to answer in.
 */
export function wake(req: WakeRequest): WakeAnswer {
  const declined = (reason: string): WakeAnswer => ({ queued: false, reason });
  return transaction(() => {
    const ws = getWorkspace(req.workspaceId);
    if (!ws) return declined(`Kestrel has no workspace ${req.workspaceId}`);
    if (!isCrewMember(req.agentId)) return declined(`${req.agentId} is not on the crew`);
    if (req.surface !== "channel") return declined(req.surface === "issue" ? "waking on an issue is not built yet" : `unknown surface "${req.surface}"`);
    ensureGeneral(ws.id);
    const channel = listChannels(ws.id, true).find((c) => c.id === req.subjectId || c.name === req.subjectId.replace(/^#/, ""));
    if (!channel) return declined(`no channel ${req.subjectId} in this workspace`);
    if (channel.archivedAt) return declined(`#${channel.name} is archived`);
    if (!channel.memberIds.includes(req.agentId)) return declined(`${req.agentId} is not a member of #${channel.name}`);
    const message = req.messageId ? messageOrNull(req.messageId) : (listTopLevel("channel", channel.id, { limit: 1 })[0] ?? null);
    if (!message) return declined(req.messageId ? `no message ${req.messageId}` : `#${channel.name} has no messages yet for the wake to point at`);
    if (message.subjectKind !== "channel" || message.subjectId !== channel.id) return declined(`message ${message.id} is not in #${channel.name}`);
    if (conversationTurnActive(req.agentId, message.parentId ?? message.id)) return declined("already active in this discussion");
    if (triggerWakesSince(req.agentId, ws.id, new Date(Date.now() - 60 * 60_000).toISOString()) >= MAX_WAKES_PER_AGENT_HOUR) {
      return declined("wake budget for this hour is spent");
    }
    const delivery = insertTriggerDelivery(message, req.agentId, { name: req.trigger, reason: req.reason, replyIn: req.replyIn ?? "thread", key: req.key ?? "" });
    return delivery ? { queued: true, deliveryId: delivery.id } : declined("already woken for this");
  });
}
