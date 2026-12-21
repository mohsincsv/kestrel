import { createHash } from "node:crypto";
import { defineTool, type ExtensionContext, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { Goal } from "../../../shared/types.js";
import type { SessionHost } from "../host.js";
import { GOAL_CONTINUATION } from "../pi-manager.js";
import { now, reply, stringEnum } from "./util.js";

// The goal extension . While a goal is
// active, each settled run is followed by a hidden goal-continuation message that starts the next one. A
// continuation run whose activity (tool calls and results) is empty or repeats the previous run's stops the
// loop as `waiting`; the owner stopping a run pauses it; owner input re-arms it. State lives in the session
// file as `goal-state` custom entries and is mirrored into the projection for the UI.

export const GOAL_STATE = "goal-state";
const MAX_ITERATIONS = 12;

type GoalState = Goal & {
  /** False once a continuation made no progress; owner input or resume sets it again. */
  wanted: boolean;
  lastDigest: string | null;
  timeUsedMs: number;
};

function publicGoal(g: GoalState): Goal {
  const { wanted: _w, lastDigest: _d, timeUsedMs: _t, ...goal } = g;
  return goal;
}

function continuationPrompt(objective: string, seconds: number): string {
  return [
    `Continue working toward the goal: ${objective}`,
    `Time spent on it so far: ${seconds}s.`,
    'Take the next concrete step. When the objective is fully met, call `goal` with op "complete", then give the owner your final report.',
    "If you are blocked on something only the owner can decide, call `ask_user`.",
  ].join("\n\n");
}

export function goalExtension(host: SessionHost): ExtensionFactory {
  return (pi) => {
    let state: GoalState | null = null;
    let ctxRef: ExtensionContext | null = null;
    let run = { continuation: false, startedAt: 0, activity: [] as string[], modelError: false };
    const calls = new Map<string, string>();

    function save(next: GoalState): Goal {
      state = next;
      pi.appendEntry(GOAL_STATE, next);
      const goal = publicGoal(next);
      host.update((p) => {
        p.goal = goal;
      });
      host.emit({ type: "goal", goal });
      return goal;
    }

    function patch(fields: Partial<GoalState>): Goal | null {
      return state ? save({ ...state, ...fields, updatedAt: now() }) : null;
    }

    /** On the next tick, so every settled handler has run and pi is idle. */
    function continueIfWanted(): void {
      setImmediate(() => {
        const g = state;
        if (!g || g.status !== "active" || !g.wanted || !ctxRef?.isIdle() || ctxRef.hasPendingMessages()) return;
        if (g.iterations >= g.maxIterations) {
          patch({ status: "paused", pausedReason: `Reached the ${g.maxIterations}-turn limit.` });
          return;
        }
        patch({ iterations: g.iterations + 1 });
        pi.sendMessage({ customType: GOAL_CONTINUATION, content: continuationPrompt(g.objective, Math.round(g.timeUsedMs / 1000)), display: false }, { triggerTurn: true });
      });
    }

    host.goal = {
      current: () => (state ? publicGoal(state) : null),
      pause() {
        if (state?.status !== "active" && state?.status !== "waiting") return null;
        return patch({ status: "paused", wanted: false, pausedReason: "You paused the goal." });
      },
      resume() {
        if (!state || state.status === "complete" || state.status === "dropped") return null;
        const goal = patch({ status: "active", wanted: true, lastDigest: null, pausedReason: undefined, iterations: Math.min(state.iterations, state.maxIterations - 1) });
        continueIfWanted();
        return goal;
      },
      drop: () => patch({ status: "dropped", pausedReason: undefined }),
    };

    pi.on("session_start", (_event, ctx) => {
      ctxRef = ctx;
      for (const e of ctx.sessionManager.getBranch()) {
        if (e.type === "custom" && e.customType === GOAL_STATE) state = (e.data as GoalState | undefined) ?? null;
      }
    });

    pi.on("input", () => {
      const g = state;
      if (g && (g.status === "waiting" || (g.status === "active" && (!g.wanted || g.lastDigest)))) {
        patch({ status: "active", wanted: true, lastDigest: null, pausedReason: undefined });
      }
    });

    pi.on("before_agent_start", (event, ctx) => {
      ctxRef = ctx;
      run = { continuation: event.messageType === "custom" && event.message.customType === GOAL_CONTINUATION, startedAt: Date.now(), activity: [], modelError: false };
    });

    pi.on("tool_execution_start", (e) => {
      calls.set(e.toolCallId, `${e.toolName} ${JSON.stringify(e.args ?? {})}`);
    });

    pi.on("tool_execution_end", (e) => {
      run.activity.push(`${calls.get(e.toolCallId) ?? e.toolName}\n${JSON.stringify(e.result?.content ?? null)}\n${e.isError}`);
      calls.delete(e.toolCallId);
    });

    pi.on("message_end", (e) => {
      if (e.message.role === "assistant") run.modelError = (e.message as AssistantMessage).stopReason === "error";
    });

    pi.on("agent_settled", (e, ctx) => {
      ctxRef = ctx;
      const g = state;
      if (!g || g.status !== "active") return;
      const timeUsedMs = g.timeUsedMs + (run.startedAt ? Date.now() - run.startedAt : 0);
      if (e.aborted) return void patch({ status: "paused", pausedReason: "You stopped the run.", timeUsedMs });
      // Recovery owns model errors; the loop picks up again once a recovery run settles cleanly.
      if (run.modelError) return void patch({ timeUsedMs });
      const digest = run.activity.length ? createHash("sha1").update(run.activity.join("\n\n")).digest("hex") : "";
      if (run.continuation && (!digest || digest === g.lastDigest)) {
        return void patch({
          status: "waiting",
          wanted: false,
          timeUsedMs,
          pausedReason: "The last turn made no new progress, so Kestrel stopped continuing. Send a message or resume to keep going.",
        });
      }
      patch({ timeUsedMs, lastDigest: digest || g.lastDigest });
      continueIfWanted();
    });

    pi.registerTool(
      defineTool({
        name: "goal",
        label: "Goal",
        description:
          'A durable objective Kestrel keeps you working on across turns. While it is active, Kestrel wakes you after each turn with a continuation message, until you mark it complete, a turn makes no new progress, or the owner stops it. Ops: create (give `objective`: a clear, checkable outcome), get (the goal and its status), resume (continue a paused or waiting goal), complete (only when the objective is truly met; then write your final report), drop (abandon it).',
        parameters: Type.Object({
          op: stringEnum(["create", "get", "resume", "complete", "drop"] as const),
          objective: Type.Optional(Type.String({ minLength: 1, maxLength: 4000, description: "The outcome to reach. Needed for create." })),
        }),
        async execute(_id, { op, objective }) {
          const open = state && state.status !== "complete" && state.status !== "dropped";
          switch (op) {
            case "create": {
              const text = objective?.trim();
              if (!text) return reply("create needs an `objective`.", true);
              const at = now();
              save({ objective: text, status: "active", iterations: 0, maxIterations: MAX_ITERATIONS, createdAt: at, updatedAt: at, wanted: true, lastDigest: null, timeUsedMs: 0 });
              return reply(`Goal set: ${text}\nKestrel will wake you after each turn until you call goal with op "complete".`);
            }
            case "get":
              return reply(state ? JSON.stringify(publicGoal(state), null, 2) : "No goal is set.");
            case "resume":
              if (!open) return reply("There is no paused or waiting goal to resume.", true);
              patch({ status: "active", wanted: true, lastDigest: null, pausedReason: undefined });
              return reply("Goal resumed.");
            case "complete":
              if (!open) return reply("There is no open goal to complete.", true);
              patch({ status: "complete", pausedReason: undefined });
              return reply("Goal marked complete. Now give the owner your final report: what was achieved and where the evidence is.");
            case "drop":
              if (!open) return reply("There is no open goal to drop.", true);
              patch({ status: "dropped", pausedReason: undefined });
              return reply("Goal dropped.");
          }
        },
      }),
    );
  };
}
