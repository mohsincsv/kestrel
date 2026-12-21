import { randomUUID } from "node:crypto";
import { type Tool, validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Express } from "express";
import type { SessionRecord } from "../../shared/types.js";
import { claudeToolProgress } from "../claude-bridge.js";
import { getChat, getWorkspace } from "../store.js";
import { HOOKS, TOOL_GROUPS } from "./extensions/index.js";
import { SessionHost } from "./host.js";
import type { KernelManager } from "./kernel-manager.js";
import type { Models } from "./models.js";
import type { PiManagerPool } from "./pool.js";
import { chatProjections, chatRecord } from "./projections.js";

// Kestrel's tools for Claude Code chats. The kestrel-mcp server that `claude` starts
// lists and calls them through these routes, and the bridge runs the same tool definitions a pi chat gets, on a
// SessionHost built from the chat. Names, schemas, results and refusals therefore read the same in both engines.

/** The pi tools a Claude Code chat reaches through kestrel-mcp, in the order they are listed. */
export const CLAUDE_CHAT_TOOLS = ["python", "channels", "issues", "update_plan", "set_session_name", "documents", "swarm"] as const;
type ClaudeChatTool = (typeof CLAUDE_CHAT_TOOLS)[number];
const isClaudeChatTool = (name: string): name is ClaudeChatTool => (CLAUDE_CHAT_TOOLS as readonly string[]).includes(name);

/** A Claude Code chat as the session its tools act for: the chat id (which also keys its kernel), the lead `main`, its workspace. */
export function claudeChatRecord(chatId: string): SessionRecord | null {
  const chat = getChat(chatId);
  const ws = chat?.engine === "claude-code" ? getWorkspace(chat.workspaceId) : null;
  return chat && ws ? chatRecord(chat, ws.path) : null;
}

type ToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;
type ResultEvent = { toolName: string; toolCallId: string; input: unknown; content: ToolResult["content"]; details: unknown; isError: boolean };
type ResultHook = (event: ResultEvent) => { content?: ToolResult["content"] } | undefined | void;

interface ChatTools {
  tools: Map<string, ToolDefinition>;
  /** `tool_result` hooks (the output store), applied to every result as pi applies them. */
  onResult: ResultHook[];
}

/**
 * Runs the extension groups against a stand-in for pi's ExtensionAPI that keeps what they register. These tools
 * and the output store use only the members below. Claude Code has no pi session, so `appendEntry` (the plan's session
 * entry) and `setSessionName` do nothing; the plan lives in the stored tool call and the title in the chat file.
 */
function chatTools(host: SessionHost): ChatTools {
  const out: ChatTools = { tools: new Map(), onResult: [] };
  const standIn = {
    registerTool: (def: ToolDefinition) => void out.tools.set(def.name, def),
    on: (event: string, handler: ResultHook) => void (event === "tool_result" && out.onResult.push(handler)),
    appendEntry: () => {},
    setSessionName: () => {},
  } as unknown as ExtensionAPI;
  const groups = new Set([...CLAUDE_CHAT_TOOLS.map((name) => TOOL_GROUPS[name]), HOOKS["output-store"]]);
  for (const group of groups) void group(host)(standIn);
  return out;
}

const textOf = (content: ToolResult["content"]) => content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");

/** One call, as pi's agent loop runs it: arguments validated against the schema, a thrown error read as an error result, then the result hooks. */
async function runTool(host: SessionHost, name: ClaudeChatTool, raw: unknown, signal: AbortSignal): Promise<{ text: string; isError: boolean }> {
  const { tools, onResult } = chatTools(host);
  const def = tools.get(name);
  if (!def) throw new Error(`${name} is not registered by its extension group`);
  const toolCallId = `cc-${randomUUID().slice(0, 8)}`;
  let input: Record<string, unknown> = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  let result: ToolResult;
  try {
    const prepared = (def.prepareArguments ? def.prepareArguments(input) : input) as Record<string, unknown>;
    input = validateToolArguments({ name, description: def.description, parameters: def.parameters } as Tool, { type: "toolCall", id: toolCallId, name, arguments: prepared as never });
    const onUpdate = (partial: ToolResult) => claudeToolProgress(host.record.id, name, raw, textOf(partial.content));
    result = await def.execute(toolCallId, input as never, signal, onUpdate as never, undefined as never);
  } catch (err) {
    result = { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], details: {}, isError: true } as ToolResult;
  }
  const isError = Boolean((result as { isError?: boolean }).isError);
  for (const hook of onResult) {
    const next = hook({ toolName: name, toolCallId, input, content: result.content, details: result.details, isError });
    if (next?.content) result = { ...result, content: next.content };
  }
  return { text: textOf(result.content), isError };
}

export function registerClaudeToolRoutes(app: Express, deps: { models: Models; pool: PiManagerPool; kernels: KernelManager }): void {
  const hostFor = (chatId: unknown): SessionHost | null => {
    const record = typeof chatId === "string" ? claudeChatRecord(chatId) : null;
    return record && new SessionHost(record, deps.models, chatProjections, deps.pool, deps.kernels);
  };

  // What kestrel-mcp lists: each tool's name, description and schema exactly as pi declares them to a model.
  app.get("/api/ext/tools", (req, res) => {
    const host = hostFor(req.query.chatId);
    if (!host) return void res.status(404).json({ error: "chatId must name a Claude Code chat" });
    const { tools } = chatTools(host);
    res.json({
      tools: CLAUDE_CHAT_TOOLS.map((name) => {
        const def = tools.get(name)!;
        return { name, description: def.description, inputSchema: JSON.parse(JSON.stringify(def.parameters)) };
      }),
    });
  });

  // One call from kestrel-mcp: 200 { text, isError } for every outcome the model should read, refusals included.
  // The call is aborted when kestrel-mcp hangs up (Claude Code cancelled it, or the run was stopped).
  app.post("/api/ext/tools/:name", async (req, res) => {
    const name = String(req.params.name);
    if (!isClaudeChatTool(name)) return void res.status(404).json({ error: `Kestrel has no tool "${name}" for Claude Code chats` });
    const host = hostFor(req.body?.chatId);
    if (!host) return void res.status(404).json({ error: "chatId must name a Claude Code chat" });
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    res.json(await runTool(host, name, req.body?.args, abort.signal));
  });
}
