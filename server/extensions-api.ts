import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Express, Request, Response } from "express";
import type { Goal, PendingQuestion, QuestionOption } from "../shared/types.js";
import { emitChatEvent } from "./chat-events.js";
import { isChatRunning, onRunEnd, startChatTurn } from "./claude-bridge.js";
import { KESTREL_HOME } from "./engine/crew.js";
import { getChat, getWorkspace, saveChat } from "./store.js";

// Claude Code engine only: the endpoints its Kestrel tool server calls (goal, ask_user, notify) and its goal
// loop: after each run, if the chat has an active goal, wake the lead again until it marks the goal complete,
// gets stuck, asks the owner something, or runs out of turns. Pi chats run the goal extension
// instead (server/bridge/extensions/goal.ts).

const GOALS_DIR = join(KESTREL_HOME, "goals");
const DEFAULT_MAX_ITERATIONS = 12;
const CONTINUE_DELAY_MS = 1500;

type StoredGoal = Goal & { idleRuns: number };

export function readGoal(chatId: string): StoredGoal | null {
  try {
    return JSON.parse(readFileSync(join(GOALS_DIR, `${chatId}.json`), "utf8")) as StoredGoal;
  } catch {
    return null;
  }
}

function writeGoal(chatId: string, goal: StoredGoal): StoredGoal {
  mkdirSync(GOALS_DIR, { recursive: true });
  writeFileSync(join(GOALS_DIR, `${chatId}.json`), JSON.stringify(goal, null, 2));
  emitChatEvent(chatId, { type: "goal", goal: publicGoal(goal) });
  return goal;
}

export function publicGoal(g: StoredGoal | null): Goal | null {
  if (!g) return null;
  const { idleRuns: _idle, ...rest } = g;
  return rest;
}

function pause(chatId: string, goal: StoredGoal, reason: string): void {
  writeGoal(chatId, { ...goal, status: "paused", pausedReason: reason, updatedAt: new Date().toISOString() });
  emitChatEvent(chatId, { type: "notify", title: "Goal paused", body: reason });
}

function continuationPrompt(objective: string): string {
  return [
    `Keep going on the goal: ${objective}`,
    "Take the next concrete step. When the objective is fully met, call `goal` with op \"complete\" and a short summary, then give the owner your report.",
    "If you're blocked on something only the owner can decide, call `ask_user` and end your turn.",
  ].join("\n\n");
}

export interface ExtensionsDeps {
  apiUrl: string;
  ownerFallback: () => string | null;
}

export function continueGoal(chatId: string, deps: ExtensionsDeps): boolean {
  const goal = readGoal(chatId);
  const chat = getChat(chatId);
  if (!goal || goal.status !== "active" || !chat || chat.engine !== "claude-code" || isChatRunning(chatId)) return false;
  const ws = getWorkspace(chat.workspaceId);
  if (!ws) return false;
  startChatTurn({
    chat,
    workspacePath: ws.path,
    prompt: continuationPrompt(goal.objective),
    modelTier: chat.modelTier,
    effort: chat.effort,
    permissionMode: chat.permissionMode,
    apiUrl: deps.apiUrl,
    ownerFallback: deps.ownerFallback(),
    meta: { kind: "goal-continuation" },
  });
  return true;
}

/** The composer goal row's controls for a Claude Code chat. Null when the chat has no goal. */
export function claudeGoalAction(chatId: string, op: "drop" | "resume" | "pause", deps: ExtensionsDeps): Goal | null {
  const goal = readGoal(chatId);
  if (!goal) return null;
  const now = new Date().toISOString();
  if (op === "drop") return publicGoal(writeGoal(chatId, { ...goal, status: "dropped", updatedAt: now }));
  if (op === "pause") {
    if (goal.status !== "active" && goal.status !== "waiting") return null;
    return publicGoal(writeGoal(chatId, { ...goal, status: "paused", pausedReason: "You paused the goal.", updatedAt: now }));
  }
  const next = writeGoal(chatId, { ...goal, status: "active", pausedReason: undefined, idleRuns: 0, iterations: Math.min(goal.iterations, goal.maxIterations - 1), updatedAt: now });
  continueGoal(chatId, deps);
  return publicGoal(next);
}

export function registerExtensionRoutes(app: Express, deps: ExtensionsDeps): void {
  app.post("/api/ext/goal", (req: Request, res: Response) => {
    const { chatId, op, objective, summary } = (req.body ?? {}) as Record<string, string | undefined>;
    if (!chatId || !getChat(chatId)) return void res.status(404).json({ error: "Unknown chat" });
    const now = new Date().toISOString();
    const current = readGoal(chatId);
    switch (op) {
      case "set": {
        if (!objective?.trim()) return void res.status(400).json({ error: "objective is required" });
        const goal = writeGoal(chatId, {
          objective: objective.trim(),
          status: "active",
          iterations: 0,
          maxIterations: DEFAULT_MAX_ITERATIONS,
          createdAt: now,
          updatedAt: now,
          idleRuns: 0,
        });
        return void res.json({ ok: true, goal: publicGoal(goal), note: "Kestrel will keep waking you on this goal until you mark it complete." });
      }
      case "status":
        return void res.json({ goal: publicGoal(current) });
      case "complete":
      case "drop": {
        if (!current) return void res.status(400).json({ error: "No goal is set for this chat" });
        const goal = writeGoal(chatId, { ...current, status: op === "complete" ? "complete" : "dropped", summary: summary ?? current.summary, updatedAt: now });
        if (op === "complete") emitChatEvent(chatId, { type: "notify", title: "Goal complete", body: goal.objective });
        return void res.json({ ok: true, goal: publicGoal(goal) });
      }
      default:
        return void res.status(400).json({ error: "op must be set, status, complete or drop" });
    }
  });

  app.post("/api/ext/question", (req: Request, res: Response) => {
    const { chatId, question, options, allowCustom, helpText } = (req.body ?? {}) as {
      chatId?: string;
      question?: string;
      options?: QuestionOption[];
      allowCustom?: boolean;
      helpText?: string;
    };
    const chat = chatId ? getChat(chatId) : null;
    if (!chat || !chatId) return void res.status(404).json({ error: "Unknown chat" });
    if (!question?.trim() || !Array.isArray(options) || options.length === 0) {
      return void res.status(400).json({ error: "question and at least one option are required" });
    }
    const q: PendingQuestion = {
      id: `q-${randomUUID().slice(0, 8)}`,
      question: question.trim(),
      options: options.slice(0, 5).map((o) => ({ label: String(o.label), value: String(o.value ?? o.label) })),
      allowCustom: Boolean(allowCustom),
      helpText: helpText?.trim() || undefined,
      createdAt: new Date().toISOString(),
    };
    chat.pendingQuestion = q;
    saveChat(chat);
    emitChatEvent(chatId, { type: "question", question: q });
    res.json({ ok: true });
  });

  app.post("/api/ext/notify", (req: Request, res: Response) => {
    const { chatId, title, body } = (req.body ?? {}) as Record<string, string | undefined>;
    if (!chatId || !title) return void res.status(400).json({ error: "chatId and title are required" });
    emitChatEvent(chatId, { type: "notify", title, body });
    res.json({ ok: true });
  });

  onRunEnd((info) => {
    const goal = readGoal(info.chatId);
    if (!goal || goal.status !== "active") return;
    if (info.aborted) return pause(info.chatId, goal, "You stopped the run.");
    if (info.error) return pause(info.chatId, goal, "The last run hit an error.");
    if (getChat(info.chatId)?.pendingQuestion) return; // waiting on the owner's answer
    const idleRuns = info.toolCount === 0 ? goal.idleRuns + 1 : 0;
    const iterations = goal.iterations + 1;
    const updated = { ...goal, idleRuns, iterations, updatedAt: new Date().toISOString() };
    if (idleRuns >= 2) return pause(info.chatId, updated, "No progress in the last two turns.");
    if (iterations >= goal.maxIterations) return pause(info.chatId, updated, `Reached the ${goal.maxIterations}-turn limit.`);
    writeGoal(info.chatId, updated);
    setTimeout(() => {
      try {
        continueGoal(info.chatId, deps);
      } catch (err) {
        console.error("[kestrel] goal continuation failed", err);
      }
    }, CONTINUE_DELAY_MS);
  });
}
