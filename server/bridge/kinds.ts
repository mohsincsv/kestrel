import type { SessionKind, SessionRecord } from "../../shared/types.js";
import { type HookName, TOOL_GROUPS } from "./extensions/index.js";
import { chatProjections, type ProjectionStore, runProjections } from "./projections.js";
import { chatPrompt, conversationPrompt, listenPrompt, specialistPrompt, taskPrompt, trajectoryPrompt } from "./prompts.js";

// The session-kind registry. No other file branches on kind.

export type { SessionKind, SessionRecord };

export interface KindSpec {
  tools: readonly string[];
  /** Absent until the unit that builds this kind wires it. */
  prompt?: (record: SessionRecord) => string;
  /** Where the kind's projection lives: chats in the sidebar's chats/, everything else in projections/. */
  projections: ProjectionStore;
  /** Event hooks the kind loads besides the extensions its tools bring. */
  hooks: readonly HookName[];
}

const BUILTINS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

export const KINDS: Record<SessionKind, KindSpec> = {
  chat: {
    tools: [...BUILTINS, "python", "agents", "tasks", "channels", "issues", "goal", "update_plan", "set_session_name", "model_tier", "memory", "board", "workspace_init", "ask_user", "notify", "documents", "swarm"],
    prompt: chatPrompt,
    projections: chatProjections,
    hooks: ["workspace-context", "output-store"],
  },
  specialist: { tools: [...BUILTINS, "python"], prompt: specialistPrompt, projections: runProjections, hooks: ["output-store"] },
  task: { tools: [...BUILTINS, "python", "update_plan", "channels"], prompt: taskPrompt, projections: runProjections, hooks: ["output-store"] },
  listen: { tools: ["respond"], prompt: listenPrompt, projections: runProjections, hooks: [] },
  conversation: { tools: ["channels", "issues", "tasks"], prompt: conversationPrompt, projections: runProjections, hooks: [] },
  // An agent worker's session: no built-ins and no context hooks, only the tool that goes through the trajectory's sandbox.
  trajectory: { tools: ["candidate"], prompt: trajectoryPrompt, projections: runProjections, hooks: [] },
};

/**
 * Tools that exist today: pi's built-ins plus every tool a Kestrel extension registers. Later units add theirs to
 * TOOL_GROUPS. Read at call time: the tasks extension imports this module, so TOOL_GROUPS can still be
 * initializing while this one loads.
 */
const availableTools = () => new Set<string>([...BUILTINS, ...Object.keys(TOOL_GROUPS)]);

/** The kind's tools minus the ones its row names but no unit has built yet. */
export function activeTools(kind: SessionKind): string[] {
  const available = availableTools();
  return KINDS[kind].tools.filter((t) => available.has(t));
}

/** The tools a session gets: its kind's active tools minus the ones its record disables. */
export function toolsFor(record: SessionRecord): string[] {
  return activeTools(record.kind).filter((t) => !record.disabledTools?.includes(t));
}

/**
 * What a session of each kind may do with the `tasks` tool, and the tools the task it starts loses. A kind not listed may use every built action and passes on every tool.
 */
export const TASK_CALLER_LIMITS: Partial<Record<SessionKind, { actions: readonly string[]; childLoses: readonly string[] }>> = {
  conversation: { actions: ["create_task", "list_tasks", "task_status", "steer_task", "stop_task"], childLoses: ["agents", "channels", "issues"] },
};
