// Kestrel extension tool server: a stdio MCP server loaded by the `claude` CLI
// for every Kestrel chat. stdout is the MCP channel; log to stderr only.
// Two kinds of tool: the six below run here (or post to the bridge's /api/ext routes), and the bridge's own pi tools
// (python, channels, issues, update_plan, set_session_name, documents) are listed and run by the bridge.
import os from "node:os";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { boardTool, memoryTool, TOOL_TEXT, type ToolEnv, type ToolOutcome, workspaceInit } from "./kestrel-tools.js";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
const log = (...a: unknown[]) => console.error("[kestrel-mcp]", ...a);

function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}
// Read env at call time so tests (and the CLI) can set it before launch.
const env = {
  api: () => (process.env.KESTREL_API || "").replace(/\/+$/, ""),
  chatId: () => process.env.KESTREL_CHAT_ID || "",
  workspace: () => process.env.KESTREL_WORKSPACE || "",
  home: () => expandHome(process.env.KESTREL_HOME || path.join(os.homedir(), ".kestrel")),
};
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Wrap a handler so it can never throw out. */
function safe<A>(fn: (args: A) => Promise<ToolResult> | ToolResult) {
  return async (args: A): Promise<ToolResult> => {
    try {
      return await fn(args);
    } catch (e) {
      log("handler error:", errMsg(e));
      return fail(`Tool failed: ${errMsg(e)}`);
    }
  };
}

// ---------- shared helpers ----------

const toolEnv = (): ToolEnv => ({ home: env.home(), workspace: env.workspace() });
const fromOutcome = (r: ToolOutcome): ToolResult => (r.isError ? fail(r.text) : ok(r.text));

async function post(endpoint: string, body: unknown): Promise<ToolResult & { json?: unknown }> {
  const api = env.api();
  if (!api) return fail("KESTREL_API is not set, so Kestrel cannot be reached from this tool.");
  let res: Response;
  try {
    res = await fetch(`${api}${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return fail(`Could not reach Kestrel at ${api}${endpoint}: ${errMsg(e)}`);
  }
  const raw = await res.text();
  if (!res.ok) return fail(`Kestrel returned HTTP ${res.status} for ${endpoint}: ${raw.slice(0, 500)}`);
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    json = undefined;
  }
  return { ...ok(json === undefined ? raw : JSON.stringify(json, null, 2)), json };
}

// ---------- local tools ----------

interface LocalTool {
  description: string;
  input: z.ZodRawShape;
  run: (args: never) => Promise<ToolResult> | ToolResult;
}

const LOCAL: Record<string, LocalTool> = {
  memory: {
    description: TOOL_TEXT.memory.description,
    input: {
      action: z.enum(["write", "forget", "recall"]).describe(TOOL_TEXT.memory.action),
      tier: z.enum(["profile", "note", "log"]).optional().describe(TOOL_TEXT.memory.tier),
      fact: z.string().optional().describe(TOOL_TEXT.memory.fact),
      query: z.string().optional().describe(TOOL_TEXT.memory.query),
    },
    run: (a: Parameters<typeof memoryTool>[1]) => fromOutcome(memoryTool(toolEnv(), a)),
  },
  board: {
    description: TOOL_TEXT.board.description,
    input: {
      action: z.enum(["read", "update"]),
      section: z.string().optional().describe(TOOL_TEXT.board.section),
      items: z.array(z.string()).optional().describe(TOOL_TEXT.board.items),
      mode: z.enum(["replace", "append"]).optional().describe(TOOL_TEXT.board.mode),
    },
    run: (a: Parameters<typeof boardTool>[1]) => fromOutcome(boardTool(toolEnv(), a)),
  },
  workspace_init: {
    description: TOOL_TEXT.workspace_init.description,
    input: { template: z.enum(["research", "product"]).describe(TOOL_TEXT.workspace_init.template) },
    run: (a: Parameters<typeof workspaceInit>[1]) => fromOutcome(workspaceInit(toolEnv(), a)),
  },
  goal: {
    description:
      "A durable objective you keep working on across turns. Once set, Kestrel wakes you again after each turn until you mark it complete, so use it for work that takes more than one turn. Ops: 'set' (give `objective`: a clear, checkable outcome), 'status' (see the current goal), 'complete' (give `summary` of what was achieved, only when the objective is truly met), 'drop' (abandon it, with `summary` saying why).",
    input: {
      op: z.enum(["set", "status", "complete", "drop"]),
      objective: z.string().optional().describe("The outcome to reach. Needed for set."),
      summary: z.string().optional().describe("What was achieved (complete) or why it was dropped (drop)."),
    },
    run: async (a: { op: string; objective?: string; summary?: string }) => {
      if (a.op === "set" && !a.objective?.trim()) return fail("set needs an `objective`.");
      const r = await post("/api/ext/goal", { chatId: env.chatId(), op: a.op, objective: a.objective, summary: a.summary });
      return { content: r.content, ...(r.isError ? { isError: true } : {}) };
    },
  },
  ask_user: {
    description:
      "Put a decision to the owner as a card with 1 to 5 options. Use it when you need their call and cannot reasonably pick yourself (a real trade-off, something costly or outward-facing). Give a recommendation in `helpText`. After calling it, end your turn: their answer arrives as their next message.",
    input: {
      question: z.string().describe("The question, in plain words."),
      options: z.array(z.object({ label: z.string().describe("Short text on the button."), value: z.string().describe("What you receive back if they pick it.") })).min(1).max(5),
      allowCustom: z.boolean().optional().describe("Let the owner type their own answer too."),
      helpText: z.string().optional().describe("Extra context or your recommendation."),
    },
    run: async (a: { question: string; options: { label: string; value: string }[]; allowCustom?: boolean; helpText?: string }) => {
      const r = await post("/api/ext/question", { chatId: env.chatId(), question: a.question, options: a.options, allowCustom: a.allowCustom, helpText: a.helpText });
      if (r.isError) return { content: r.content, isError: true };
      return ok("Shown to the owner as a question card. End your turn now; their answer arrives as their next message.");
    },
  },
  notify: {
    description: TOOL_TEXT.notify.description,
    input: {
      title: z.string().describe(TOOL_TEXT.notify.title),
      body: z.string().optional().describe(TOOL_TEXT.notify.body),
    },
    run: async (a: { title: string; body?: string }) => {
      const r = await post("/api/ext/notify", { chatId: env.chatId(), title: a.title, body: a.body });
      if (r.isError) return { content: r.content, isError: true };
      return ok("Notification sent.");
    },
  },
};

async function callLocal(name: string, tool: LocalTool, args: unknown): Promise<ToolResult> {
  const parsed = z.object(tool.input).safeParse(args ?? {});
  if (!parsed.success) return fail(`Invalid arguments for ${name}: ${z.prettifyError(parsed.error)}`);
  return safe(tool.run)(parsed.data as never);
}

// ---------- the bridge's tools ----------

interface BridgeTool {
  name: string;
  description: string;
  inputSchema: { type: "object"; [key: string]: unknown };
}

/** The pi tools the bridge runs for this chat. None when the bridge can't be reached, so the six local tools still work. */
async function bridgeTools(): Promise<BridgeTool[]> {
  const api = env.api();
  if (!api) return [];
  try {
    const res = await fetch(`${api}/api/ext/tools?chatId=${encodeURIComponent(env.chatId())}`, { signal: AbortSignal.timeout(15000) });
    const body = (await res.json()) as { tools?: unknown };
    if (!res.ok || !Array.isArray(body.tools)) throw new Error(`HTTP ${res.status}`);
    return body.tools as BridgeTool[];
  } catch (e) {
    log("no bridge tools:", errMsg(e));
    return [];
  }
}

/** No timeout: a python cell runs as long as its own `timeout`. Claude Code cancelling the call aborts it in the bridge too. */
async function callBridge(name: string, args: unknown, signal: AbortSignal): Promise<ToolResult> {
  const api = env.api();
  if (!api) return fail("KESTREL_API is not set, so Kestrel cannot be reached from this tool.");
  let res: Response;
  try {
    res = await fetch(`${api}/api/ext/tools/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chatId: env.chatId(), args: args ?? {} }),
      signal,
    });
  } catch (e) {
    return fail(`Could not reach Kestrel at ${api}: ${errMsg(e)}`);
  }
  const body = (await res.json().catch(() => ({}))) as { text?: string; isError?: boolean; error?: string };
  if (!res.ok) return fail(body.error ?? `Kestrel returned HTTP ${res.status} for ${name}.`);
  return body.isError ? fail(body.text ?? "") : ok(body.text ?? "");
}

// ---------- server ----------

const server = new Server({ name: "kestrel", version: "0.2.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    ...Object.entries(LOCAL).map(([name, t]) => ({
      name,
      description: t.description,
      inputSchema: z.toJSONSchema(z.object(t.input), { target: "draft-7", io: "input" }) as BridgeTool["inputSchema"],
    })),
    ...(await bridgeTools()),
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
  const { name, arguments: args } = req.params;
  const local = LOCAL[name];
  return local ? callLocal(name, local, args) : callBridge(name, args, extra.signal);
});

async function main() {
  await server.connect(new StdioServerTransport());
  // Claude Code closing our stdin ends the run: exit, so an in-flight bridge call hangs up and the bridge stops it.
  process.stdin.on("end", () => process.exit(0));
  log("ready");
}
main().catch((e) => {
  log("fatal:", errMsg(e));
  process.exit(1);
});
