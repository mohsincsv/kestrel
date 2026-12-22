import { randomUUID } from "node:crypto";
import { join } from "node:path";
import express, { type Request, type Response } from "express";
import { loopbackGuard } from "../loopback-guard.js";
import { AttachmentError, imageInputs, resolveAttachments } from "../attachments.js";
import { getAgentPersona } from "../../shared/agents.js";
import type {
  AskUserAnswer,
  ChatEngineId,
  ChatMessage,
  ChatSession,
  EffortLevel,
  Goal,
  MessageAttachment,
  ModelTier,
  PermissionMode,
  StreamEvent,
  Workspace,
} from "../../shared/types.js";
import { emitChatEvent, onChatEvent } from "../chat-events.js";
import { abortChatRun, claudeRunSnapshot, getActiveChatIds, isChatRunning, startChatTurn } from "../claude-bridge.js";
import { claudeGoalAction, publicGoal, readGoal, registerExtensionRoutes } from "../extensions-api.js";
import { deleteChat, getChat, getWorkspace, listChatsForWorkspace, listWorkspaces, saveChat } from "../store.js";
import { claudeChatRecord, registerClaudeToolRoutes } from "./claude-tools.js";
import { identifyThread, swarmMonitor } from "./swarm-monitor.js";
import { collabHub } from "./collab.js";
import { INTERRUPTED, listRuns, markInterruptedCrewRuns } from "./crew-runs.js";
import { KESTREL_HOME, readConfig } from "../engine/crew.js";
import { kernelSession } from "./extensions/python.js";
import { KernelManager, type KernelSessionSpec } from "./kernel-manager.js";
import { registerModelRoutes } from "./model-settings.js";
import { loadModels } from "./models.js";
import { registerProviderRoutes } from "./providers.js";
import { ownerFallback, startOwnerLookup } from "../owner.js";
import type { SendMode, SendReceipt } from "./pi-manager.js";
import { PiManagerPool } from "./pool.js";
import { deliveryHandler } from "./deliveries.js";
import { registerRunMessageRoute } from "./run-messages.js";
import { createSwarmService, postFeedNote } from "../swarm/bridge-client.js";
import { watchMilestones } from "../swarm/milestones.js";
import { provideSwarm } from "./extensions/swarm.js";
import { swarmRouter } from "../swarm/http.js";
import { chatRecord, markInterruptedRuns, runView } from "./projections.js";
import { registerTriggerRoutes } from "./triggers/admin.js";
import { startTriggerRunner } from "./triggers/runner.js";

const PORT = Number(process.env.KESTREL_BRIDGE_PORT || 4178);
const BRIDGE_URL = `http://127.0.0.1:${PORT}`;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface TurnOptions {
  modelTier: ModelTier;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  attachments: MessageAttachment[];
}

type GoalOp = "drop" | "resume" | "pause";

interface ChatEngine {
  send(chat: ChatSession, ws: Workspace, text: string, mode: SendMode, opts: TurnOptions): Promise<SendReceipt>;
  abort(chatId: string): Promise<boolean>;
  isRunning(chatId: string): boolean;
  runningIds(): string[];
  snapshot(chatId: string): ChatMessage | null;
  forget(chatId: string): void;
  goal(chat: ChatSession): Goal | null;
  /** The goal row's pause / resume / drop. Null when the chat has no goal to act on. */
  goalAction(chat: ChatSession, ws: Workspace, op: GoalOp): Promise<Goal | null>;
  answer(chatId: string, toolCallId: string, answers: AskUserAnswer[]): "ok" | "unknown" | "mismatch";
}

const models = await loadModels();
markInterruptedRuns();
markInterruptedCrewRuns();
// One kernel per pi session, started by its first python call; the live pool is the only source of session records.
// A Claude Code chat has no pi session, so its kernel is keyed by the chat id and its record comes from the chat.
const kernels: KernelManager = new KernelManager({
  bridgeUrl: BRIDGE_URL,
  pidDir: join(KESTREL_HOME, "kernels"),
  session: (id): KernelSessionSpec => {
    const record = pool.peek(id)?.record ?? claudeChatRecord(id);
    if (!record) throw new Error(`session ${id} is not open in this bridge`);
    return kernelSession(record);
  },
});
const pool = new PiManagerPool(models, kernels);
startOwnerLookup();
swarmMonitor.watch(identifyThread(pool));

const ENGINES: Record<ChatEngineId, ChatEngine> = {
  pi: {
    async send(chat, ws, text, mode, opts) {
      const manager = await pool.get(chatRecord(chat, ws.path), chat.effort);
      const images = opts.attachments.length && models.forTier(opts.modelTier).input.includes("image") ? imageInputs(ws.path, opts.attachments) : undefined;
      return manager.send(text, mode, { tier: opts.modelTier, effort: opts.effort, plan: opts.permissionMode === "plan", attachments: opts.attachments, images });
    },
    abort: async (id) => (await pool.peek(id)?.abort()) ?? false,
    isRunning: (id) => pool.peek(id)?.running ?? false,
    runningIds: () => pool.runningIds(),
    snapshot: (id) => pool.peek(id)?.snapshot() ?? null,
    forget: (id) => pool.dispose(id),
    goal: (chat) => chat.goal ?? null,
    async goalAction(chat, ws, op) {
      const goal = (await pool.get(chatRecord(chat, ws.path), chat.effort)).host.goal;
      return (op === "resume" ? goal?.resume() : op === "pause" ? goal?.pause() : goal?.drop()) ?? null;
    },
    answer: (id, toolCallId, answers) => pool.peek(id)?.answer(toolCallId, answers) ?? "unknown",
  },
  "claude-code": {
    async send(chat, ws, text, _mode, opts) {
      if (isChatRunning(chat.id)) throw new HttpError(409, "Claude Code chats take one message at a time. Wait for the reply or stop it.");
      return startChatTurn({ chat, workspacePath: ws.path, prompt: text, ...opts, apiUrl: BRIDGE_URL, ownerFallback: ownerFallback() });
    },
    abort: async (id) => {
      kernels.interrupt(id);
      return abortChatRun(id);
    },
    isRunning: isChatRunning,
    runningIds: () => [...getActiveChatIds()],
    snapshot: claudeRunSnapshot,
    forget: (id) => void kernels.dispose(id),
    goal: (chat) => publicGoal(readGoal(chat.id)),
    goalAction: async (chat, _ws, op) => claudeGoalAction(chat.id, op, { apiUrl: BRIDGE_URL, ownerFallback }),
    answer: () => "unknown",
  },
};

function parseEngine(raw: unknown): ChatEngineId {
  if (raw === undefined || raw === null || raw === "") return "pi";
  if (raw === "pi" || raw === "claude-code") return raw;
  throw new HttpError(400, `engine must be "pi" or "claude-code"`);
}

function runningIds(): Set<string> {
  return new Set(Object.values(ENGINES).flatMap((e) => e.runningIds()));
}

function sendError(res: Response, err: unknown): void {
  res.status(err instanceof HttpError ? err.status : 400).json({ error: err instanceof Error ? err.message : String(err) });
}

function chatOr404(req: Request): ChatSession {
  const chat = getChat(String(req.params.chatId));
  if (!chat) throw new HttpError(404, "Chat not found");
  return chat;
}

function workspaceOr404(id: string): Workspace {
  const ws = getWorkspace(id);
  if (!ws) throw new HttpError(404, "Workspace not found");
  return ws;
}

const app = express();
app.use(loopbackGuard);
app.use(express.json({ limit: "4mb" }));

registerExtensionRoutes(app, { apiUrl: BRIDGE_URL, ownerFallback });
registerClaudeToolRoutes(app, { models, pool, kernels });
registerModelRoutes(app, models, pool);
registerProviderRoutes(app, models, pool);
registerRunMessageRoute(app, pool);
const swarm = createSwarmService(models, KESTREL_HOME, pool);
provideSwarm(swarm);
watchMilestones(swarm, postFeedNote);
// A promise nobody awaits must never take the whole bridge, and every run and chat in it, down. Say which one it was and carry on.
process.on("unhandledRejection", (reason) => {
  console.error("[bridge] unhandled promise rejection:", reason instanceof Error ? (reason.stack ?? reason.message) : reason);
});
app.use("/api/swarm", swarmRouter(swarm));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, role: "bridge", port: PORT, home: KESTREL_HOME });
});

app.get("/api/workspaces/:id/chats", (req, res) => {
  try {
    const ws = workspaceOr404(String(req.params.id));
    res.json({ chats: listChatsForWorkspace(ws.id, runningIds()) });
  } catch (err) {
    sendError(res, err);
  }
});

app.post("/api/workspaces/:id/chats", (req, res) => {
  try {
    const ws = workspaceOr404(String(req.params.id));
    const agent = getAgentPersona(String(req.body?.agentId ?? "claude"));
    const now = new Date().toISOString();
    const chat: ChatSession = {
      id: `chat-${randomUUID().slice(0, 10)}`,
      workspaceId: ws.id,
      title: String(req.body?.title ?? "").trim() || "New chat",
      engine: req.body?.engine ? parseEngine(req.body.engine) : readConfig().defaultEngine,
      sessionFile: null,
      agentId: agent.id,
      modelTier: (req.body?.modelTier as ModelTier) || agent.defaultTier,
      effort: (req.body?.effort as EffortLevel) || "high",
      permissionMode: (req.body?.permissionMode as PermissionMode) || "auto",
      claudeSessionId: null,
      messages: [],
      runtimeMeta: { claudeSessionId: null, model: null, permissionMode: null, tools: [], mcpServers: [], rateLimit: null },
      createdAt: now,
      updatedAt: now,
    };
    saveChat(chat);
    res.status(201).json({ chat });
  } catch (err) {
    sendError(res, err);
  }
});

app.get("/api/chats/:chatId", (req, res) => {
  try {
    const chat = chatOr404(req);
    const engine = ENGINES[chat.engine];
    res.json({ chat: { ...chat, running: engine.isRunning(chat.id), goal: engine.goal(chat) } });
  } catch (err) {
    sendError(res, err);
  }
});

app.patch("/api/chats/:chatId", (req, res) => {
  try {
    const chat = chatOr404(req);
    const b = req.body ?? {};
    if (typeof b.title === "string" && b.title.trim()) chat.title = b.title.trim().slice(0, 120);
    if (typeof b.modelTier === "string") chat.modelTier = b.modelTier as ModelTier;
    if (typeof b.effort === "string") chat.effort = b.effort as EffortLevel;
    if (typeof b.permissionMode === "string") chat.permissionMode = b.permissionMode as PermissionMode;
    if (typeof b.agentId === "string") chat.agentId = getAgentPersona(b.agentId).id;
    if (b.engine !== undefined && parseEngine(b.engine) !== chat.engine) {
      if (chat.messages.length || ENGINES[chat.engine].isRunning(chat.id)) throw new HttpError(409, "A chat's engine can change only before its first message");
      ENGINES[chat.engine].forget(chat.id);
      chat.engine = parseEngine(b.engine);
    }
    chat.updatedAt = new Date().toISOString();
    saveChat(chat);
    res.json({ chat: { ...chat, running: ENGINES[chat.engine].isRunning(chat.id) } });
  } catch (err) {
    sendError(res, err);
  }
});

app.delete("/api/chats/:chatId", async (req, res) => {
  const chatId = String(req.params.chatId);
  const chat = getChat(chatId);
  if (chat) {
    const engine = ENGINES[chat.engine];
    await engine.abort(chatId).catch(() => false);
    engine.forget(chatId);
  }
  swarmMonitor.forget(chatId);
  res.json({ ok: deleteChat(chatId) });
});

/** SSE of one session's StreamEvents. Subscribes before reading the snapshot, so a late subscriber misses nothing. */
function streamSession(req: Request, res: Response, id: string, snapshot: () => ChatMessage | null): void {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  res.write(": connected\n\n");
  const send = (event: StreamEvent) => res.write(`data: ${JSON.stringify(event)}\n\n`);
  const keepAlive = setInterval(() => res.write(": ping\n\n"), 15000);
  const unsubscribe = onChatEvent(id, send);
  const live = snapshot();
  if (live) send({ type: "snapshot", message: live });
  req.on("close", () => {
    clearInterval(keepAlive);
    unsubscribe();
  });
}

app.get("/api/chats/:chatId/stream", (req, res) => {
  const chatId = String(req.params.chatId);
  streamSession(req, res, chatId, () => {
    const chat = getChat(chatId);
    return chat ? ENGINES[chat.engine].snapshot(chatId) : null;
  });
});

function turnRoute(modeOf: (body: Record<string, unknown>) => SendMode) {
  return async (req: Request, res: Response) => {
    try {
      const chat = chatOr404(req);
      const ws = workspaceOr404(chat.workspaceId);
      const prompt = String(req.body?.prompt ?? "").trim();
      let attachments: MessageAttachment[];
      try {
        attachments = resolveAttachments(ws.path, req.body?.attachments);
      } catch (err) {
        throw err instanceof AttachmentError ? new HttpError(400, err.message) : err;
      }
      if (!prompt && !attachments.length) throw new HttpError(400, "Message cannot be empty");
      if (chat.pendingQuestion) {
        chat.pendingQuestion = null;
        saveChat(chat);
        emitChatEvent(chat.id, { type: "question", question: null });
      }
      const opts: TurnOptions = {
        modelTier: (req.body?.modelTier as ModelTier) || chat.modelTier,
        effort: (req.body?.effort as EffortLevel) || chat.effort,
        permissionMode: (req.body?.permissionMode as PermissionMode) || chat.permissionMode,
        attachments,
      };
      res.status(202).json(await ENGINES[chat.engine].send(chat, ws, prompt, modeOf(req.body ?? {}), opts));
    } catch (err) {
      sendError(res, err);
    }
  };
}

app.post("/api/chats/:chatId/messages", turnRoute((b) => (b.mode === "steer" ? "steer" : "prompt")));
app.post("/api/chats/:chatId/steer", turnRoute(() => "steer"));
app.post("/api/chats/:chatId/followup", turnRoute(() => "followUp"));

// Owner controls from the UI goal strip.
app.post("/api/chats/:chatId/goal", async (req, res) => {
  try {
    const chat = chatOr404(req);
    const op = String(req.body?.op ?? "");
    if (op !== "drop" && op !== "resume" && op !== "pause") throw new HttpError(400, "op must be pause, resume or drop");
    const goal = await ENGINES[chat.engine].goalAction(chat, workspaceOr404(chat.workspaceId), op);
    if (!goal) throw new HttpError(404, "No goal for this chat");
    res.json({ goal });
  } catch (err) {
    sendError(res, err);
  }
});

// The owner's answers to a waiting ask_user call, one per question, in order.
app.post("/api/chats/:chatId/answer", (req, res) => {
  try {
    const chat = chatOr404(req);
    const toolCallId = String(req.body?.toolCallId ?? "");
    const answers = req.body?.answers as unknown;
    const valid = Array.isArray(answers) && answers.every((a) => typeof a === "string" || (Array.isArray(a) && a.every((x) => typeof x === "string")));
    if (!toolCallId || !valid) throw new HttpError(400, "toolCallId and answers (one string or list of strings per question) are required");
    const result = ENGINES[chat.engine].answer(chat.id, toolCallId, answers as AskUserAnswer[]);
    if (result === "unknown") throw new HttpError(409, "No question with that toolCallId is waiting");
    if (result === "mismatch") throw new HttpError(400, "Give exactly one answer per question");
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
});

app.post("/api/chats/:chatId/abort", async (req, res) => {
  try {
    const chat = chatOr404(req);
    res.json({ ok: true, aborted: await ENGINES[chat.engine].abort(chat.id) });
  } catch (err) {
    sendError(res, err);
  }
});

// The crew work a session started (specialist runs and tasks), oldest first.
app.get("/api/runs", (req, res) => {
  const parentId = String(req.query.parentId ?? "");
  if (!parentId) return void res.status(400).json({ error: "parentId is required" });
  res.json({ runs: listRuns((r) => r.parentId === parentId) });
});

// Any session's projection by id (chats and the kinds that live outside the sidebar), for the crew and channel units.
app.get("/api/runs/:sessionId", (req, res) => {
  const id = String(req.params.sessionId);
  const run = runView(id);
  if (!run) return void res.status(404).json({ error: "Session not found" });
  res.json({ run: { ...run, running: pool.peek(id)?.running ?? false } });
});

// A run session's StreamEvents (specialist, task or channel session) for the UI's run tab; late subscribers get a snapshot.
app.get("/api/runs/:sessionId/stream", (req, res) => {
  const id = String(req.params.sessionId);
  streamSession(req, res, id, () => pool.peek(id)?.snapshot() ?? null);
});

// One agent-update line to a session (the steer backbone): steers a running
// session, starts a turn on an idle one, and resumes an evicted one first.
app.post("/api/runs/:sessionId/notify", async (req, res) => {
  try {
    const line = String(req.body?.line ?? "").trim();
    if (!line) throw new HttpError(400, "line is required");
    if (!(await pool.notify(String(req.params.sessionId), line))) throw new HttpError(404, "Session not found");
    res.status(202).json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
});

// The swarm monitor's threads across workspaces.
app.get("/api/swarm/monitor", (_req, res) => {
  const names = new Map(listWorkspaces().map((w) => [w.id, w.name]));
  res.json(swarmMonitor.view((id) => names.get(id) ?? null));
});

// A listen or reply delivery from kestrel-api's dispatcher. Answers once
// the delivery's turn has settled: 2xx done (or already done), 400 malformed, 5xx retry later.
const runDelivery = deliveryHandler(pool);
app.post("/internal/deliveries", async (req, res) => {
  const { status, body } = await runDelivery(req.body);
  res.status(status).json(body);
});

// rlm.ask from a session's Python kernel: one completion on the economy tier.
app.post("/internal/rlm", async (req, res) => {
  const prompt = req.body?.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) return void res.status(400).json({ error: "prompt must be a non-empty string" });
  const admission = kernels.admitRlm(req.get("x-kernel-token"));
  if (!admission.ok) return void res.status(admission.status).json({ error: admission.error });
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });
  try {
    const reply = await models.runtime.completeSimple(
      models.forTier("economy"),
      { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
      { signal: abort.signal },
    );
    if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(reply.errorMessage || `the model stopped (${reply.stopReason})`);
    res.json({ text: reply.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("") });
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: `the economy model failed: ${err instanceof Error ? err.message : String(err)}` });
  }
});

const server = app.listen(PORT, "127.0.0.1", () => {
  console.log(`[bridge] listening on ${BRIDGE_URL}`);
});
// Documents' collaboration rooms on /collab; no other upgrade is served.
server.on("upgrade", (req, socket, head) => {
  if (!collabHub.handleUpgrade(req, socket, head)) socket.destroy();
});

// Agents' triggers wake them on a schedule or when a channel message matches.
const triggers = startTriggerRunner();
// The Heartbeat tab lists, writes and switches those triggers.
registerTriggerRoutes(app, triggers);

function shutdown(): void {
  void triggers?.stop();
  const disposed = pool.disposeAll(INTERRUPTED);
  for (const id of getActiveChatIds()) abortChatRun(id);
  void collabHub.close();
  server.close();
  // Kernels get their stdin closed and a SIGKILL after a second, so this wait is short and none outlives the bridge.
  void Promise.all([disposed, swarm.shutdown()]).finally(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
