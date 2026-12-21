import { randomUUID } from "node:crypto";
import type {
  Channel,
  ConversationMessage,
  Delivery,
  DeliveryKind,
  DeliveryPayload,
  DeliveryStatus,
  Feeling,
  RespondDecision,
  TriggerWake,
} from "../../shared/types.js";
import { getWorkspace } from "../store.js";
import { type Actor, addReaction, FEELING_EMOJI, getChannel, getMessage, insertMessage, recentContext } from "./conversations.js";
import { ApiError, db, newId, now, transaction } from "./db.js";

/** Deepest delivery the producer creates: a human post starts at 0, and each agent post in the chain adds 1. */
const MAX_DELIVERY_DEPTH = 3;

// Lifecycle: pending -> running (claimed) -> completed | failed, with running -> pending for a retry.
// Every transition is a conditional UPDATE on the statuses it may leave, so repeating one is a no-op.

interface DeliveryRow {
  id: string;
  message_id: string;
  agent_id: string;
  kind: DeliveryKind;
  status: DeliveryStatus;
  not_before: string;
  depth: number;
  ancestry_json: string;
  session_id: string;
  response_message_id: string | null;
  decision: RespondDecision | null;
  reason: string | null;
  attempts: number;
  error: string | null;
  created_at: string;
  updated_at: string;
  trigger_json: string | null;
}

function toDelivery(row: DeliveryRow): Delivery {
  return {
    id: row.id,
    messageId: row.message_id,
    agentId: row.agent_id,
    kind: row.kind,
    status: row.status,
    notBefore: row.not_before,
    depth: row.depth,
    ancestry: JSON.parse(row.ancestry_json) as string[],
    sessionId: row.session_id,
    responseMessageId: row.response_message_id,
    decision: row.decision,
    reason: row.reason,
    attempts: row.attempts,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.trigger_json ? { trigger: JSON.parse(row.trigger_json) as TriggerWake } : {}),
  };
}

function one(sql: string, params: Record<string, string | number | null>): Delivery | null {
  const row = db.prepare(sql).get(params) as DeliveryRow | undefined;
  return row ? toDelivery(row) : null;
}

function getDelivery(id: string): Delivery {
  const delivery = one("SELECT * FROM deliveries WHERE id = $id", { id });
  if (!delivery) throw new ApiError(404, `Delivery ${id} not found`);
  return delivery;
}

export function deliveriesFor(messageId: string): Delivery[] {
  const rows = db.prepare("SELECT * FROM deliveries WHERE message_id = ? ORDER BY rowid").all(messageId) as unknown as DeliveryRow[];
  return rows.map(toDelivery);
}

/** Claims the oldest due pending delivery, counting the attempt. */
export function claimNext(): Delivery | null {
  return one(
    `UPDATE deliveries SET status = 'running', attempts = attempts + 1, updated_at = $now
     WHERE id = (SELECT id FROM deliveries WHERE status = 'pending' AND not_before <= $now ORDER BY not_before, rowid LIMIT 1)
     RETURNING *`,
    { now: now() },
  );
}

export function markCompleted(id: string, outcome: { decision?: RespondDecision; reason?: string; responseMessageId?: string } = {}): Delivery | null {
  return one(
    `UPDATE deliveries SET status = 'completed', error = NULL, updated_at = $now,
       decision = COALESCE($decision, decision), reason = COALESCE($reason, reason),
       response_message_id = COALESCE($response, response_message_id)
     WHERE id = $id AND status IN ('pending', 'running') RETURNING *`,
    { id, now: now(), decision: outcome.decision ?? null, reason: outcome.reason ?? null, response: outcome.responseMessageId ?? null },
  );
}

export function markRetry(id: string, error: string, delayMs: number): Delivery | null {
  return one(
    `UPDATE deliveries SET status = 'pending', error = $error, not_before = $notBefore, updated_at = $now
     WHERE id = $id AND status = 'running' RETURNING *`,
    { id, error, notBefore: new Date(Date.now() + delayMs).toISOString(), now: now() },
  );
}

export function markFailed(id: string, error: string): Delivery | null {
  return one(`UPDATE deliveries SET status = 'failed', error = $error, updated_at = $now WHERE id = $id AND status IN ('pending', 'running') RETURNING *`, {
    id,
    error,
    now: now(),
  });
}

/** A claim left by a previous API process can never finish; put it back in the queue (at-least-once delivery). */
export function requeueOrphans(): number {
  return Number(db.prepare("UPDATE deliveries SET status = 'pending', updated_at = ? WHERE status = 'running'").run(now()).changes);
}


interface PlannedDelivery {
  agentId: string;
  kind: DeliveryKind;
  depth: number;
  ancestry: string[];
}

/**
 * Who hears a new message. A human post starts a chain at depth 0. An agent post continues the chain of the
 * delivery it answers (or starts one at depth 1), adds its author to the ancestry, and never reaches an agent
 * already in it. @mentioned agents get `reply`, other members `listen`. Nothing past MAX_DELIVERY_DEPTH.
 */
function planDeliveries(author: Actor, memberIds: string[], mentions: string[], cause: Pick<Delivery, "depth" | "ancestry"> | null): PlannedDelivery[] {
  const human = author.kind === "human";
  const depth = human ? 0 : (cause?.depth ?? 0) + 1;
  if (depth > MAX_DELIVERY_DEPTH) return [];
  const ancestry = human ? [] : [...(cause?.ancestry ?? []), author.id];
  return [...new Set([...mentions, ...memberIds])]
    .filter((agentId) => !ancestry.includes(agentId))
    .map((agentId) => ({ agentId, kind: mentions.includes(agentId) ? "reply" : "listen", depth, ancestry }));
}

function sessionIdFor(message: ConversationMessage, plan: PlannedDelivery): string {
  if (plan.kind === "listen") return `listen-${randomUUID()}`;
  const thread8 = (message.parentId ?? message.id).replace(/^msg-/, "").slice(0, 8);
  return `conv-${thread8}-${plan.agentId}`;
}

/** Inserts a delivery unless the agent already has one of that kind for the message. */
function insertDelivery(message: ConversationMessage, plan: PlannedDelivery): Delivery | null {
  const stamp = now();
  return one(
    `INSERT OR IGNORE INTO deliveries (id, message_id, agent_id, kind, status, not_before, depth, ancestry_json, session_id, created_at, updated_at)
     VALUES ($id, $message, $agent, $kind, 'pending', $now, $depth, $ancestry, $session, $now, $now) RETURNING *`,
    {
      id: newId("dlv"),
      message: message.id,
      agent: plan.agentId,
      kind: plan.kind,
      now: stamp,
      depth: plan.depth,
      ancestry: JSON.stringify(plan.ancestry),
      session: sessionIdFor(message, plan),
    },
  );
}

/**
 * Queues the wake one of an agent's triggers asked for, pointing at `message`. A trigger starts a chain of its own
 * (depth 0, no ancestry) and runs in the agent's conversation session for that thread. Null when the agent already
 * has a wake with the same trigger and key (the message's id when the trigger gave no key).
 */
export function insertTriggerDelivery(message: ConversationMessage, agentId: string, wake: TriggerWake): Delivery | null {
  const stamp = now();
  return one(
    `INSERT OR IGNORE INTO deliveries (id, message_id, agent_id, kind, status, not_before, depth, ancestry_json, session_id, created_at, updated_at, trigger_json, wake_key)
     VALUES ($id, $message, $agent, 'trigger', 'pending', $now, 0, '[]', $session, $now, $now, $trigger, $key) RETURNING *`,
    {
      id: newId("dlv"),
      message: message.id,
      agent: agentId,
      now: stamp,
      session: sessionIdFor(message, { agentId, kind: "trigger", depth: 0, ancestry: [] }),
      trigger: JSON.stringify(wake),
      key: `${wake.name}:${wake.key || message.id}`,
    },
  );
}

/** True while the agent has a reply or trigger turn queued or running in the thread rooted at `rootId`. */
export function conversationTurnActive(agentId: string, rootId: string): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM deliveries d JOIN messages m ON m.id = d.message_id
         WHERE d.agent_id = ? AND d.kind IN ('reply', 'trigger') AND d.status IN ('pending', 'running') AND COALESCE(m.parent_id, m.id) = ? LIMIT 1`,
      )
      .get(agentId, rootId),
  );
}

/** How many trigger wakes the agent got in the workspace since `since` (ISO time). */
export function triggerWakesSince(agentId: string, workspaceId: string, since: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM deliveries d JOIN messages m ON m.id = d.message_id
       WHERE d.kind = 'trigger' AND d.agent_id = ? AND m.workspace_id = ? AND d.created_at > ?`,
    )
    .get(agentId, workspaceId, since) as { n: number };
  return row.n;
}

function produce(message: ConversationMessage, channel: Channel, cause: Delivery | null): Delivery[] {
  const plans = planDeliveries({ kind: message.actorKind, id: message.actorId }, channel.memberIds, message.mentions, cause);
  return plans.map((plan) => insertDelivery(message, plan)).filter((d): d is Delivery => d !== null);
}

/** Posts to a channel and creates the deliveries it causes. `deliveryId` names the delivery an agent is answering. */
export function postToChannel(
  channelId: string,
  input: { actor: Actor; body: string; parentId?: string | null; deliveryId?: string },
): { message: ConversationMessage; deliveries: Delivery[] } {
  return transaction(() => {
    const channel = getChannel(channelId);
    if (channel.archivedAt) throw new ApiError(409, `#${channel.name} is archived`);
    let cause: Delivery | null = null;
    if (input.deliveryId) {
      cause = getDelivery(input.deliveryId);
      if (input.actor.kind !== "agent" || cause.agentId !== input.actor.id) {
        throw new ApiError(400, `Delivery ${cause.id} belongs to ${cause.agentId}, not ${input.actor.id}`);
      }
    }
    const message = insertMessage({
      workspaceId: channel.workspaceId,
      subjectKind: "channel",
      subjectId: channel.id,
      parentId: input.parentId ?? null,
      actor: input.actor,
      body: input.body,
    });
    if (cause) db.prepare("UPDATE deliveries SET response_message_id = COALESCE(response_message_id, ?) WHERE id = ?").run(message.id, cause.id);
    return { message, deliveries: produce(message, channel, cause) };
  });
}


export type RespondInput = { agentId: string; deliveryId: string; reason?: string } & (
  | { decision: "silent" }
  | { decision: "react"; feeling: Feeling }
  | { decision: "reply"; body: string }
  | { decision: "join" }
);

export interface RespondResult {
  delivery: Delivery;
  message: ConversationMessage;
  reply?: ConversationMessage;
  replyDelivery?: Delivery;
}

/** One answer per delivery: silent completes it, react adds a reaction, reply posts in the thread, join queues a reply delivery. */
export function respond(messageId: string, input: RespondInput): RespondResult {
  return transaction(() => {
    const delivery = getDelivery(input.deliveryId);
    if (delivery.messageId !== messageId || delivery.agentId !== input.agentId) {
      throw new ApiError(400, `Delivery ${delivery.id} is ${delivery.agentId}'s delivery of ${delivery.messageId}`);
    }
    if (delivery.status === "completed" || delivery.status === "failed") throw new ApiError(409, `Delivery ${delivery.id} is already ${delivery.status}`);
    const agent: Actor = { kind: "agent", id: input.agentId };
    const message = getMessage(messageId);
    const result: Omit<RespondResult, "delivery" | "message"> = {};
    switch (input.decision) {
      case "silent":
        break;
      case "react":
        addReaction(messageId, agent, FEELING_EMOJI[input.feeling]);
        break;
      case "reply":
        result.reply = postToChannel(message.subjectId, { actor: agent, body: input.body, parentId: message.id, deliveryId: delivery.id }).message;
        break;
      case "join": {
        if (delivery.kind !== "listen") throw new ApiError(400, "join escalates a listen delivery; this one is already a reply");
        const plan: PlannedDelivery = { agentId: agent.id, kind: "reply", depth: delivery.depth, ancestry: delivery.ancestry };
        result.replyDelivery =
          insertDelivery(message, plan) ?? (one("SELECT * FROM deliveries WHERE message_id = $m AND agent_id = $a AND kind = 'reply'", { m: messageId, a: agent.id }) as Delivery);
        break;
      }
    }
    const completed = markCompleted(delivery.id, { decision: input.decision, reason: input.reason, responseMessageId: result.reply?.id }) as Delivery;
    return { delivery: completed, message: getMessage(messageId), ...result };
  });
}

export function deliveryPayload(delivery: Delivery): DeliveryPayload {
  const message = getMessage(delivery.messageId);
  const channel = getChannel(message.subjectId);
  const workspace = getWorkspace(channel.workspaceId);
  if (!workspace) throw new ApiError(410, `Workspace ${channel.workspaceId} no longer exists`);
  return { delivery, message, channel, recentMessages: recentContext(message), workspace: { id: workspace.id, name: workspace.name, path: workspace.path } };
}
