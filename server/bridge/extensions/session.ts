import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ModelTier, PlanStep } from "../../../shared/types.js";
import type { SessionHost } from "../host.js";
import { now, reply, stringEnum } from "./util.js";

// set_session_name, update_plan and model_tier .

export const CURRENT_PLAN = "kestrel_current_plan";
export const MODEL_TIER = "kestrel.model_tier";

const TIERS = ["economy", "balanced", "frontier"] as const satisfies readonly ModelTier[];
const TIER_USE: Record<ModelTier, string> = {
  economy: "clear, bounded, low-risk work",
  balanced: "routine professional work",
  frontier: "ambiguous, novel, difficult or consequential work",
};

export function sessionTools(host: SessionHost): ExtensionFactory {
  return (pi) => {
    pi.registerTool(
      defineTool({
        name: "set_session_name",
        label: "Set session name",
        description: "Give this conversation a short, specific title (at most 80 characters) that says what the work is. Set it once the topic is clear, and again if the topic changes.",
        parameters: Type.Object({ title: Type.String({ minLength: 1, maxLength: 80, description: "The new title." }) }),
        async execute(_id, { title }) {
          const clean = title.replace(/\s+/g, " ").trim().slice(0, 80);
          if (!clean) return reply("The title cannot be empty.", true);
          pi.setSessionName(clean);
          host.update((p) => {
            p.title = clean;
          });
          host.emit({ type: "session_info_changed", title: clean });
          return reply(`Session renamed to "${clean}".`);
        },
      }),
    );

    pi.registerTool(
      defineTool({
        name: "update_plan",
        label: "Update plan",
        description:
          "Keep a short checklist of the steps for multi-step work (at most 20). Send the whole plan every time, with each step's status; at most one step is in_progress. The owner sees it as a checklist, so keep steps concrete.",
        parameters: Type.Object({
          plan: Type.Array(
            Type.Object({
              step: Type.String({ minLength: 1, maxLength: 240 }),
              status: stringEnum(["pending", "in_progress", "completed"] as const),
            }),
            { maxItems: 20 },
          ),
          explanation: Type.Optional(Type.String({ maxLength: 500, description: "Why the plan changed, if it did." })),
        }),
        async execute(_id, { plan, explanation }) {
          if (plan.filter((s) => s.status === "in_progress").length > 1) return reply("At most one step can be in_progress.", true);
          const steps: PlanStep[] = plan.map((s) => ({ step: s.step.trim(), status: s.status }));
          pi.appendEntry(CURRENT_PLAN, { plan: steps, explanation, updatedAt: now() });
          const done = steps.filter((s) => s.status === "completed").length;
          const current = steps.find((s) => s.status === "in_progress");
          return reply(`Plan saved: ${done} of ${steps.length} done${current ? `; now: ${current.step}` : ""}.`);
        },
      }),
    );

    const describe = (tier: ModelTier) => {
      const m = host.models.forTier(tier);
      return `${tier} (${m.provider}/${m.id})`;
    };

    pi.registerTool(
      defineTool({
        name: "model_tier",
        label: "Model tier",
        description: `See or change which model tier you run on. Omit \`tier\` to see the current one. ${TIERS.map((t) => `${t}: ${TIER_USE[t]}`).join("; ")}. The switch applies from your next model call.`,
        parameters: Type.Object({ tier: Type.Optional(stringEnum(TIERS)) }),
        async execute(_id, { tier }) {
          const current = host.record.tier;
          if (!tier) return reply(`Current tier: ${describe(current)}.`);
          if (tier === current) return reply(`Already on ${describe(tier)}.`);
          if (!(await pi.setModel(host.models.forTier(tier)))) return reply(`Could not switch to ${tier}: its provider has no credentials.`, true);
          host.record.tier = tier;
          pi.appendEntry(MODEL_TIER, { tier });
          host.update((p) => {
            p.modelTier = tier;
          });
          host.emit({ type: "session_info_changed", modelTier: tier });
          return reply(`Switched from ${current} to ${describe(tier)}. Your next model call uses it.`);
        },
      }),
    );
  };
}
