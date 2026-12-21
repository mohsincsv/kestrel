import { z } from "zod";
import type { DeliveryKind, DeliveryPayload, EffortLevel, ModelTier, SessionKind, SessionRecord } from "../../shared/types.js";
import { readRoster } from "../engine/crew.js";
import { swarmMonitor } from "./swarm-monitor.js";
import { readLedger, writeLedger } from "./delivery-ledger.js";
import { postUnsentAnswer } from "./extensions/comms.js";
import { type PiManager, TRIGGER_WAKE, type TriggerWakeDetails } from "./pi-manager.js";
import type { PiManagerPool } from "./pool.js";
import { resumeInfo } from "./projections.js";
import { conversationTurn, listenTurn, triggerTurn } from "./prompts.js";

// POST /internal/deliveries: runs one kestrel-api delivery as a pool
// session and answers once its turn has settled. Idempotent by delivery id: a repeat of a running delivery awaits
// the same run, and a settled one (recorded in the session's ledger on disk) is answered at once.

interface DeliveryKindSpec {
  session: SessionKind;
  tier: ModelTier;
  effort: EffortLevel;
  /** The prompt that starts the delivery's turn, given the delivery the session answered before this one. */
  turn: (payload: DeliveryPayload, previous: DeliveryPayload | null) => string;
  /** Listen sessions answer exactly one delivery, so they are closed once it settles instead of idling for ten minutes. */
  disposeWhenSettled: boolean;
  /** How the turn reaches the session: as a prompt, or as a hidden message that labels the run with its cause. */
  start: (manager: PiManager, turn: string, payload: DeliveryPayload) => unknown;
  /** Whether a plain-text answer the agent never posted goes up as its reply (only when someone asked it directly). */
  postsUnsentAnswer: boolean;
}

const asPrompt = (manager: PiManager, turn: string) => manager.send(turn, "prompt");

function asTriggerWake(manager: PiManager, turn: string, { delivery }: DeliveryPayload): void {
  const details: TriggerWakeDetails = { trigger: delivery.trigger?.name ?? "", reason: delivery.trigger?.reason ?? "" };
  manager.wake(TRIGGER_WAKE, turn, details);
}

const DELIVERY_KINDS: Record<DeliveryKind, DeliveryKindSpec> = {
  listen: { session: "listen", tier: "economy", effort: "low", turn: listenTurn, disposeWhenSettled: true, start: asPrompt, postsUnsentAnswer: false },
  reply: { session: "conversation", tier: "balanced", effort: "medium", turn: conversationTurn, disposeWhenSettled: false, start: asPrompt, postsUnsentAnswer: true },
  trigger: { session: "conversation", tier: "balanced", effort: "medium", turn: triggerTurn, disposeWhenSettled: false, start: asTriggerWake, postsUnsentAnswer: false },
};

const id = z.string().min(1);
const nullable = z.string().nullable();
const message = z.object({
  id,
  workspaceId: id,
  subjectKind: z.enum(["channel", "issue"]),
  subjectId: id,
  parentId: nullable,
  actorKind: z.enum(["human", "agent"]),
  actorId: id,
  body: z.string(),
  mentions: z.array(z.string()),
  reactions: z.array(z.object({ emoji: z.string(), actorIds: z.array(z.string()) })),
  replyCount: z.number().int(),
  resolvedAt: nullable,
  createdAt: z.string(),
});

const payloadSchema = z
  .object({
    delivery: z.object({
      id,
      messageId: id,
      agentId: id,
      kind: z.enum(["listen", "reply", "trigger"]),
      status: z.enum(["pending", "running", "completed", "failed"]),
      notBefore: z.string(),
      depth: z.number().int().min(0),
      ancestry: z.array(z.string()),
      sessionId: z.string().regex(/^(listen|conv)-[A-Za-z0-9_-]+$/),
      responseMessageId: nullable,
      decision: z.enum(["silent", "react", "reply", "join"]).nullable(),
      reason: nullable,
      attempts: z.number().int(),
      error: nullable,
      createdAt: z.string(),
      updatedAt: z.string(),
      trigger: z.object({ name: id, reason: z.string(), replyIn: z.enum(["thread", "channel"]), key: z.string() }).optional(),
    }),
    message,
    channel: z.object({
      id,
      workspaceId: id,
      name: id,
      purpose: z.string(),
      kind: z.enum(["public", "private"]),
      isGeneral: z.boolean(),
      archivedAt: nullable,
      memberIds: z.array(z.string()),
      createdAt: z.string(),
    }),
    recentMessages: z.array(message),
    workspace: z.object({ id, name: z.string(), path: id }),
  })
  .superRefine(({ delivery, message, channel }, ctx) => {
    const roster = readRoster();
    const crew = [roster.lead.id, ...roster.specialists.map((s) => s.id)];
    const sessionShape = delivery.kind === "listen" ? delivery.sessionId.startsWith("listen-") : delivery.sessionId.startsWith("conv-") && delivery.sessionId.endsWith(`-${delivery.agentId}`);
    const problems = [
      crew.includes(delivery.agentId) ? "" : `delivery.agentId: "${delivery.agentId}" is not on the crew roster`,
      delivery.messageId === message.id ? "" : "delivery.messageId: does not name message.id",
      message.subjectKind === "channel" && message.subjectId === channel.id ? "" : "message: is not a message in channel",
      sessionShape ? "" : `delivery.sessionId: a ${delivery.kind} delivery needs ${delivery.kind === "listen" ? "listen-<uuid>" : `conv-<thread8>-${delivery.agentId}`}`,
      (delivery.kind === "trigger") === Boolean(delivery.trigger) ? "" : "delivery.trigger: a trigger delivery, and only a trigger delivery, names the trigger that woke the agent",
    ];
    for (const p of problems) if (p) ctx.addIssue({ code: "custom", message: p });
  }) satisfies z.ZodType<DeliveryPayload>;

export interface DeliveryReply {
  status: number;
  body: { ok: true; sessionId: string; repeat?: true } | { error: string };
}

export function deliveryHandler(pool: PiManagerPool): (raw: unknown) => Promise<DeliveryReply> {
  const inflight = new Map<string, Promise<DeliveryReply>>();
  /** The latest delivery turn per session; the next one for that session starts after it, so each turn has one current delivery. */
  const lanes = new Map<string, Promise<DeliveryReply>>();

  async function run(payload: DeliveryPayload): Promise<DeliveryReply> {
    const { delivery, workspace } = payload;
    const spec = DELIVERY_KINDS[delivery.kind];
    try {
      const previous = readLedger(delivery.sessionId);
      const settled = previous?.settled ?? [];
      writeLedger({ sessionId: delivery.sessionId, current: payload, settled });
      const resumed = resumeInfo(delivery.sessionId);
      const record: SessionRecord = resumed?.record ?? {
        id: delivery.sessionId,
        kind: spec.session,
        agentId: delivery.agentId,
        workspaceId: workspace.id,
        cwd: workspace.path,
        tier: spec.tier,
        createdAt: new Date().toISOString(),
      };
      const manager = await pool.get(record, resumed?.effort ?? spec.effort);
      swarmMonitor.label(delivery.sessionId, `#${payload.channel.name}`);
      const sent = spec.start(manager, spec.turn(payload, previous?.current ?? null), payload);
      const done = manager.idle();
      await sent;
      const outcome = await done;
      if (outcome.status === "failed") return { status: 502, body: { error: `The agent's turn ended in an error: ${outcome.error ?? "unknown error"}` } };
      if (spec.postsUnsentAnswer && outcome.status === "completed") {
        await postUnsentAnswer(payload, outcome.text).catch((err) => console.error(`[bridge] posting ${delivery.agentId}'s plain-text answer failed`, err));
      }
      writeLedger({ sessionId: delivery.sessionId, current: payload, settled: [...settled, delivery.id] });
      return { status: 200, body: { ok: true, sessionId: delivery.sessionId } };
    } catch (err) {
      return { status: 500, body: { error: err instanceof Error ? err.message : String(err) } };
    } finally {
      if (spec.disposeWhenSettled) pool.dispose(delivery.sessionId);
    }
  }

  return async (raw) => {
    const parsed = payloadSchema.safeParse(raw);
    if (!parsed.success) {
      return { status: 400, body: { error: parsed.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ") } };
    }
    const { id: deliveryId, sessionId } = parsed.data.delivery;
    if (readLedger(sessionId)?.settled.includes(deliveryId)) return { status: 200, body: { ok: true, sessionId, repeat: true } };
    let reply = inflight.get(deliveryId);
    if (!reply) {
      const turn = (lanes.get(sessionId) ?? Promise.resolve()).then(() => run(parsed.data));
      inflight.set(deliveryId, turn);
      lanes.set(sessionId, turn);
      void turn.then(() => {
        inflight.delete(deliveryId);
        if (lanes.get(sessionId) === turn) lanes.delete(sessionId);
      });
      reply = turn;
    }
    return reply;
  };
}
