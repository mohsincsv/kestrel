import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { SessionHost } from "../host.js";
import { candidateTool } from "./candidate.js";
import { askUser } from "./ask-user.js";
import { channelsTool, issuesTool, respondTool } from "./comms.js";
import { workspaceContext } from "./context.js";
import { crewTools } from "./crew.js";
import { documentsTool } from "./documents.js";
import { goalExtension } from "./goal.js";
import { workspaceTools } from "./memory.js";
import { outputStore } from "./output-store.js";
import { pythonTool } from "./python.js";
import { sessionTools } from "./session.js";
import { swarmTool } from "./swarm.js";
import { taskTools } from "./tasks.js";

type Group = (host: SessionHost) => ExtensionFactory;

/** Each Kestrel tool and the extension group that registers it. A session loads the groups its kind's tools need; pi's tool allowlist hides the rest of a group. */
export const TOOL_GROUPS: Record<string, Group> = {
  set_session_name: sessionTools,
  update_plan: sessionTools,
  model_tier: sessionTools,
  memory: workspaceTools,
  board: workspaceTools,
  workspace_init: workspaceTools,
  notify: workspaceTools,
  ask_user: askUser,
  goal: goalExtension,
  respond: respondTool,
  channels: channelsTool,
  issues: issuesTool,
  agents: crewTools,
  tasks: taskTools,
  python: pythonTool,
  documents: documentsTool,
  swarm: swarmTool,
  candidate: candidateTool,
};

/** Extensions that hook events instead of adding tools; a kind lists the ones it loads. */
export const HOOKS = {
  "workspace-context": workspaceContext,
  "output-store": outputStore,
} satisfies Record<string, Group>;

export type HookName = keyof typeof HOOKS;

export function kestrelExtensions(host: SessionHost, tools: readonly string[], hooks: readonly HookName[]): ExtensionFactory[] {
  const groups = new Set<Group>(hooks.map((h) => HOOKS[h]));
  for (const t of tools) {
    const g = TOOL_GROUPS[t];
    if (g) groups.add(g);
  }
  return [...groups].map((g) => g(host));
}
