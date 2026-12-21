import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const root = join(tmpdir(), `kestrel-pi-spike-${Date.now()}`);
const cwd = join(root, "ws");
const sessionDir = join(root, "sessions");
mkdirSync(cwd, { recursive: true });

const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: join(root, "models.json") });
modelRuntime.registerProvider("kestrel-local", {
  baseUrl: "http://127.0.0.1:8080/v1",
  api: "openai-completions",
  apiKey: "none",
  models: [{ id: "kestrel-local", name: "Qwen3 1.7B (local)", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 2048 }],
});
const model = modelRuntime.getModel("kestrel-local", "kestrel-local");
if (!model) throw new Error("model not registered");

const toolCalls: string[] = [];
const ext: ExtensionFactory = (pi) => {
  pi.on("tool_call", (e) => {
    toolCalls.push(e.toolName);
    return undefined;
  });
};

const echo = defineTool({
  name: "echo",
  label: "Echo",
  description: "Echo text back. Use it when asked to echo something.",
  parameters: Type.Object({ text: Type.String() }),
  execute: async (_id, p) => ({ content: [{ type: "text", text: `ECHO:${p.text}` }], details: {} }),
});

const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
const resourceLoader = new DefaultResourceLoader({
  cwd, agentDir: root, settingsManager,
  noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  systemPromptOverride: () => "You are a test agent. When asked to echo, call the echo tool, then answer in one short sentence.",
  appendSystemPromptOverride: () => [],
  extensionFactories: [ext],
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  cwd, agentDir: root, model, thinkingLevel: "off", modelRuntime, settingsManager, resourceLoader,
  sessionManager: SessionManager.create(cwd, sessionDir), tools: ["read", "ls", "echo"], customTools: [echo],
});
await session.bindExtensions({ onError: (e: unknown) => console.error("ext error", e) });

const events = new Map<string, number>();
let text = "";
session.subscribe((ev) => {
  events.set(ev.type, (events.get(ev.type) ?? 0) + 1);
  if (ev.type === "message_update" && ev.assistantMessageEvent.type === "text_delta") text += ev.assistantMessageEvent.delta;
});

const t0 = Date.now();
await session.prompt("Echo the word kestrel using the echo tool.");
const ms = Date.now() - t0;
const file = session.sessionFile;
console.log(JSON.stringify({ ms, toolCalls, events: Object.fromEntries(events), text: text.slice(0, 300), sessionFile: file, sessionFileExists: file ? existsSync(file) : false }, null, 2));
session.dispose();
