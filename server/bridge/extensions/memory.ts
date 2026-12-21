import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { KESTREL_HOME } from "../../engine/crew.js";
import { boardTool, memoryTool, TOOL_TEXT, type ToolEnv, type ToolOutcome, workspaceInit } from "../../extensions/kestrel-tools.js";
import type { SessionHost } from "../host.js";
import { reply, stringEnum } from "./util.js";

// memory, board, workspace_init and notify: the same implementation the Claude Code engine reaches
// through kestrel-mcp.ts, registered here as pi tools.

export function workspaceTools(host: SessionHost): ExtensionFactory {
  const env = (): ToolEnv => ({ home: KESTREL_HOME, workspace: host.record.cwd });
  const out = (r: ToolOutcome) => reply(r.text, r.isError);
  return (pi) => {
    pi.registerTool(
      defineTool({
        name: "memory",
        label: "Memory",
        description: TOOL_TEXT.memory.description,
        parameters: Type.Object({
          action: stringEnum(["write", "forget", "recall"] as const, TOOL_TEXT.memory.action),
          tier: Type.Optional(stringEnum(["profile", "note", "log"] as const, TOOL_TEXT.memory.tier)),
          fact: Type.Optional(Type.String({ description: TOOL_TEXT.memory.fact })),
          query: Type.Optional(Type.String({ description: TOOL_TEXT.memory.query })),
        }),
        execute: async (_id, a) => out(memoryTool(env(), a)),
      }),
    );
    pi.registerTool(
      defineTool({
        name: "board",
        label: "Board",
        description: TOOL_TEXT.board.description,
        parameters: Type.Object({
          action: stringEnum(["read", "update"] as const),
          section: Type.Optional(Type.String({ description: TOOL_TEXT.board.section })),
          items: Type.Optional(Type.Array(Type.String(), { description: TOOL_TEXT.board.items })),
          mode: Type.Optional(stringEnum(["replace", "append"] as const, TOOL_TEXT.board.mode)),
        }),
        execute: async (_id, a) => out(boardTool(env(), a)),
      }),
    );
    pi.registerTool(
      defineTool({
        name: "workspace_init",
        label: "Workspace init",
        description: TOOL_TEXT.workspace_init.description,
        parameters: Type.Object({ template: stringEnum(["research", "product"] as const, TOOL_TEXT.workspace_init.template) }),
        execute: async (_id, a) => out(workspaceInit(env(), a)),
      }),
    );
    pi.registerTool(
      defineTool({
        name: "notify",
        label: "Notify",
        description: TOOL_TEXT.notify.description,
        parameters: Type.Object({
          title: Type.String({ minLength: 1, description: TOOL_TEXT.notify.title }),
          body: Type.Optional(Type.String({ description: TOOL_TEXT.notify.body })),
        }),
        async execute(_id, { title, body }) {
          host.emit({ type: "notify", title: title.trim(), body: body?.trim() || undefined });
          return reply("Notification sent.");
        },
      }),
    );
  };
}
