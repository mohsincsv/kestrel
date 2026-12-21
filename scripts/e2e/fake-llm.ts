// A scripted OpenAI-compatible chat completions server for deterministic end-to-end checks.
// Env: FAKE_LLM_PORT (default 8099), FAKE_LLM_LOG (JSONL file; one line per request received).
import { appendFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { RULES, textOf, type FakeReply, type FakeRequest, type OpenAiMessage } from "./fake-llm-rules.js";

const PORT = Number(process.env.FAKE_LLM_PORT || 8099);
const LOG = process.env.FAKE_LLM_LOG;

// Kestrel's hidden workspace context rides along as a user message after the run's prompt; markers live in
// the messages around it, so it is kept apart.
const isContext = (text: string) => text.startsWith("<kestrel_workspace_context>");

function parseRequest(body: { messages?: OpenAiMessage[]; tools?: Array<{ function?: { name?: string } }> }): FakeRequest {
  const messages = body.messages ?? [];
  const userAll = messages.filter((m) => m.role === "user").map((m) => textOf(m.content));
  const users = userAll.filter((t) => !isContext(t));
  const last = messages[messages.length - 1];
  return {
    messages,
    toolNames: (body.tools ?? []).map((t) => t.function?.name ?? "").filter(Boolean),
    system: messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content)).join("\n\n"),
    lastRole: last?.role,
    lastUserText: users[users.length - 1] ?? "",
    lastToolResult: last?.role === "tool" ? textOf(last.content) : null,
    userTexts: users,
    contextTexts: userAll.filter(isContext),
  };
}

function decide(req: FakeRequest): { rule: string; reply: FakeReply } {
  for (const rule of RULES) {
    const m = rule.match(req);
    if (m) return { rule: rule.name, reply: rule.reply(req, typeof m === "boolean" ? null : m) };
  }
  throw new Error("RULES must end with a catch-all rule");
}

function chunks(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let callSeq = 0;

async function stream(res: ServerResponse, model: string, reply: FakeReply, includeUsage: boolean): Promise<void> {
  const id = `chatcmpl-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  let closed = false;
  res.on("close", () => {
    closed = true;
  });
  const send = (choiceDelta: Record<string, unknown>, finish: string | null = null) => {
    if (closed) return;
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: choiceDelta, finish_reason: finish }] })}\n\n`);
  };
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  send({ role: "assistant", content: "" });
  for (const c of chunks(reply.text ?? "", reply.chunkSize ?? 8)) {
    if (closed) return;
    send({ content: c });
    if (reply.chunkDelayMs) await sleep(reply.chunkDelayMs);
  }
  (reply.toolCalls ?? []).forEach((call, index) => {
    const args = JSON.stringify(call.arguments);
    send({ tool_calls: [{ index, id: `call_${++callSeq}`, type: "function", function: { name: call.name, arguments: "" } }] });
    for (const c of chunks(args, 6)) send({ tool_calls: [{ index, function: { arguments: c } }] });
  });
  send({}, reply.finishReason ?? (reply.toolCalls?.length ? "tool_calls" : "stop"));
  if (closed) return;
  if (includeUsage) {
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}

function complete(res: ServerResponse, model: string, reply: FakeReply): void {
  const toolCalls = (reply.toolCalls ?? []).map((c) => ({ id: `call_${++callSeq}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } }));
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      id: `chatcmpl-${Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: "assistant", content: reply.text ?? null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: reply.finishReason ?? (toolCalls.length ? "tool_calls" : "stop") }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
  );
}

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") return void res.end("ok");
  if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
    res.writeHead(404, { "Content-Type": "application/json" });
    return void res.end(JSON.stringify({ error: { message: `no route ${req.method} ${req.url}` } }));
  }
  let raw = "";
  req.on("data", (d: Buffer) => (raw += d.toString("utf8")));
  req.on("end", () => {
    const body = JSON.parse(raw);
    const parsed = parseRequest(body);
    const { rule, reply } = decide(parsed);
    if (LOG) {
      appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), rule, model: body.model, stream: Boolean(body.stream), system: parsed.system, tools: parsed.toolNames, toolSpecs: body.tools ?? [], userTexts: parsed.userTexts, contextTexts: parsed.contextTexts, messages: parsed.messages })}\n`);
    }
    const model = String(body.model ?? "fake");
    if (reply.error) {
      res.writeHead(reply.error.status, { "Content-Type": "application/json" });
      return void res.end(JSON.stringify({ error: { message: reply.error.message, type: "invalid_request_error" } }));
    }
    if (body.stream) void stream(res, model, reply, Boolean(body.stream_options?.include_usage));
    else complete(res, model, reply);
  });
});

server.listen(PORT, "127.0.0.1", () => console.log(`[fake-llm] listening on http://127.0.0.1:${PORT}`));
