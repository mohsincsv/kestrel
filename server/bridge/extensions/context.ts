import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { KESTREL_HOME, readConfig } from "../../engine/crew.js";
import { memoryProfile, readBoard } from "../../extensions/kestrel-tools.js";
import { ownerFallback } from "../../owner.js";
import type { SessionHost } from "../host.js";

// The internal hook: before a run starts, a hidden custom message
// carries the owner's memory profile and the workspace board as they are now, so the system prompt can stay
// fixed for the session's life. It is sent only when it differs from the newest copy still in context.

export const WORKSPACE_CONTEXT = "kestrel_workspace_context";
const BOARD_LIMIT = 4000;

export function workspaceContextText(cwd: string): string {
  const owner = readConfig().ownerName || ownerFallback() || "the owner";
  const profile = memoryProfile(KESTREL_HOME);
  const board = readBoard(cwd);
  const boardText = board
    ? board.length > BOARD_LIMIT
      ? `${board.slice(0, BOARD_LIMIT)}\n…(truncated; read .kestrel/BOARD.md for the rest)`
      : board
    : "This workspace has no board yet. If real research or product work starts here, offer to set one up with `workspace_init`.";
  return [
    `<${WORKSPACE_CONTEXT}>`,
    "Background from Kestrel, refreshed before this turn because it changed. It is not a message from the owner, and it replaces any earlier copy.",
    `## What you know about ${owner}`,
    profile || "Nothing saved yet. Save lasting facts about them with `memory` (tier profile).",
    "## Workspace board (.kestrel/BOARD.md)",
    boardText,
    `</${WORKSPACE_CONTEXT}>`,
  ].join("\n\n");
}

export function workspaceContext(host: SessionHost): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (_event, ctx) => {
      const content = workspaceContextText(host.record.cwd);
      const entries = ctx.sessionManager.buildContextEntries();
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (e.type !== "custom_message" || e.customType !== WORKSPACE_CONTEXT) continue;
        if (e.content === content) return;
        break;
      }
      return { message: { customType: WORKSPACE_CONTEXT, content, display: false } };
    });
  };
}
