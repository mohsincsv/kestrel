import type { ConversationMessage, Delivery } from "../../../shared/types.js";

/** What one agent did with one message, reduced from its deliveries of that message. */
export type Outcome =
  | { kind: "triaging" }
  | { kind: "writing" }
  | { kind: "replied"; messageId: string | null }
  | { kind: "reacted"; emoji: string | null }
  | { kind: "silent"; reason: string | null }
  | { kind: "failed"; error: string | null };

export type OutcomeKind = Outcome["kind"];

export interface OutcomeGroup {
  kind: OutcomeKind;
  agents: Array<{ agentId: string; outcome: Outcome }>;
}

const OUTCOME_ORDER: OutcomeKind[] = ["triaging", "writing", "replied", "reacted", "silent", "failed"];

export const LIVE_OUTCOMES = new Set<OutcomeKind>(["triaging", "writing"]);

export function isActive(d: Delivery): boolean {
  return d.status === "pending" || d.status === "running";
}

function outcomeOf(agentId: string, deliveries: Delivery[], message: ConversationMessage): Outcome {
  // A reply delivery (an @mention, or a listen that chose `join`) supersedes the agent's listen delivery.
  const d = deliveries.find((x) => x.kind === "reply") ?? deliveries[0];
  if (isActive(d)) return { kind: d.kind === "listen" ? "triaging" : "writing" };
  if (d.status === "failed") return { kind: "failed", error: d.error };
  if (d.decision === "react") {
    return { kind: "reacted", emoji: message.reactions.find((r) => r.actorIds.includes(agentId))?.emoji ?? null };
  }
  if (d.decision === "reply" || d.responseMessageId) return { kind: "replied", messageId: d.responseMessageId };
  if (d.decision === "join") return { kind: "writing" };
  return { kind: "silent", reason: d.reason };
}

export function groupOutcomes(message: ConversationMessage, deliveries: Delivery[]): OutcomeGroup[] {
  const byAgent = new Map<string, Delivery[]>();
  for (const d of deliveries) byAgent.set(d.agentId, [...(byAgent.get(d.agentId) ?? []), d]);
  const groups = new Map<OutcomeKind, OutcomeGroup>();
  for (const [agentId, ds] of byAgent) {
    const outcome = outcomeOf(agentId, ds, message);
    const group = groups.get(outcome.kind) ?? { kind: outcome.kind, agents: [] };
    group.agents.push({ agentId, outcome });
    groups.set(outcome.kind, group);
  }
  return OUTCOME_ORDER.flatMap((k) => groups.get(k) ?? []);
}
