import { randomUUID } from "node:crypto";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ImageContent, ToolCall } from "@earendil-works/pi-ai";
import { withAttachmentNote } from "../../shared/attachments.js";
import type { AskUserAnswer, ChatMessage, EffortLevel, MessageAttachment, MessageUsage, ModelTier, RunCause, SessionRecord, StreamEvent, ToolCallBlock } from "../../shared/types.js";
import { getChat } from "../store.js";
import type { SessionHost } from "./host.js";
import { sessionModel } from "./models.js";

// One pi AgentSession, its live controls, and its projection (the rows the UI renders).
// A run is agent_start .. agent_settled. Each message the run takes in (the owner's prompt, a steer or
// follow-up pi delivers mid-run, or a Kestrel custom message such as an agent update) gets a user row and a
// fresh assistant row; pi events fold into the open one.

const MAX_TOOL_OUTPUT = 24_000;

/** Custom message types Kestrel sends to wake an agent. */
export const AGENT_UPDATES = "kestrel_agent_updates";
export const RECOVERY = "kestrel_interrupted_turn_recovery";
export const GOAL_CONTINUATION = "goal-continuation";
export const TRIGGER_WAKE = "kestrel_trigger_wake";

/** The details of a trigger wake's custom message: what its run's labelled row shows. */
export interface TriggerWakeDetails {
  trigger: string;
  reason: string;
}

/** The custom messages that get a labelled row; any other custom message (the hidden workspace context) gets none. */
const RUN_CAUSES: Record<string, RunCause> = {
  [AGENT_UPDATES]: "agent-update",
  [RECOVERY]: "recovery",
  [GOAL_CONTINUATION]: "goal-continuation",
  [TRIGGER_WAKE]: "trigger",
};

/** The text a labelled row shows: an agent update's lines, a trigger wake's trigger and reason; other causes show only their label. */
const CAUSE_TEXT: Partial<Record<RunCause, (m: { content?: unknown; details?: unknown }) => string>> = {
  "agent-update": (m) => textOf(m.content),
  trigger: (m) => {
    const { trigger, reason } = (m.details ?? {}) as Partial<TriggerWakeDetails>;
    return [trigger, reason && reason !== trigger ? reason : ""].filter(Boolean).join(" · ");
  },
};

/** A python cell can stream a frame per write, so the UI gets the newest partial result at most this often. */
const PROGRESS_MS = 100;
const MAX_UPDATE_CHARS = 600;
const MAX_QUEUED_UPDATES = 20;
const MAX_RECOVERY = 6;
const RECOVERY_TEXT = "Your last turn was interrupted by a model error. Continue from where you stopped.";

/** Plan mode: the only tools a run keeps, the ones that read, ask and plan. */
const PLAN_TOOLS = new Set(["read", "grep", "find", "ls", "update_plan", "ask_user", "set_session_name", "goal"]);
const PLAN_NOTE =
  "Plan mode is on. Read and investigate, then propose a plan for the owner. You can't change anything: editing, commands, Python and the crew are off until the owner switches back to Act.";

export interface SendOptions {
  tier?: ModelTier;
  effort?: EffortLevel;
  /** Plan mode on or off from this message on; left alone when absent. */
  plan?: boolean;
  attachments?: MessageAttachment[];
  /** Attached images, for a model that takes them. */
  images?: ImageContent[];
}

export type SendMode = "prompt" | "steer" | "followUp";
export type SendReceipt = { userMessage: ChatMessage; assistantMessageId: string } | { queued: "steer" | "followUp" };

/** How a session's work ended once it went idle, and its final reply (what a specialist or task hands back). */
export interface RunOutcome {
  status: "completed" | "failed" | "stopped";
  text: string;
  error?: string;
}

const newId = () => `msg-${randomUUID().slice(0, 10)}`;

/** A reply stopped for length before it said anything: the prompt left no room, so a retry would hit the same wall. */
function noRoomError(promptTokens: number, contextWindow: number): string {
  const n = (v: number) => v.toLocaleString("en-US");
  const window = contextWindow ? ` of its ${n(contextWindow)}-token context window` : "";
  return `The model had no room to answer: the prompt took ${n(promptTokens)} tokens${window}. Give this tier a model with a bigger window in Settings → Models.`;
}
const now = () => new Date().toISOString();

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p: { type?: string; text?: string }) => (p.type === "text" ? (p.text ?? "") : p.type === "image" ? "[image]" : "")).join("\n");
}

class Run {
  readonly rows: ChatMessage[] = [];
  assistant!: ChatMessage;
  /** pi echoes the message that started the run as its first message_start; only later ones are mid-run input. */
  private awaitingOwn: "user" | "custom" | null;
  /** A run woken by a custom message is announced once that message names its cause. */
  announced: boolean;
  aborted = false;
  error: string | undefined;
  /** The model itself failed (as opposed to pi refusing the prompt), which is what recovery retries. */
  modelError = false;
  /** Prompt tokens of a final reply that stopped for length with no text and no tool call, else null. */
  private promptFilled: number | null = null;
  private readonly startedAt = Date.now();
  private firstTokenAt: number | null = null;
  private readonly tools = new Map<string, ToolCallBlock>();
  private toolIdByContentIndex = new Map<number, string>();
  private totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0 };
  private model: string | null = null;

  constructor(
    private readonly agentId: string,
    user: ChatMessage,
    start: "user" | "custom",
  ) {
    this.assistant = this.newAssistant();
    this.rows.push(user, this.assistant);
    this.awaitingOwn = start;
    this.announced = start === "user";
  }

  private newAssistant(): ChatMessage {
    return { id: newId(), role: "assistant", text: "", thinking: "", tools: [], createdAt: now(), agentId: this.agentId };
  }

  snapshot(): ChatMessage {
    return { ...this.assistant, tools: (this.assistant.tools ?? []).map((t) => ({ ...t })) };
  }

  /** A queued steer, follow-up or agent update reached the model: close the open reply and start the next pair. */
  private takeInput(text: string, cause?: RunCause): StreamEvent[] {
    const user: ChatMessage = { id: newId(), role: "user", text, createdAt: now(), ...(cause ? { meta: { kind: cause } } : {}) };
    this.assistant = this.newAssistant();
    this.rows.push(user, this.assistant);
    return [{ type: "run_start", messageId: this.assistant.id, userMessage: user }];
  }

  /** Labels the run's opening row; an unknown custom trigger still gets a row so the reply has somewhere to go. */
  ensureAnnounced(cause: RunCause = "agent-update", text = ""): StreamEvent[] {
    if (this.announced) return [];
    this.announced = true;
    this.awaitingOwn = null;
    this.rows[0].meta = { kind: cause };
    this.rows[0].text = text;
    return [{ type: "run_start", messageId: this.assistant.id, userMessage: this.rows[0] }];
  }

  private appendText(delta: string): StreamEvent {
    this.firstTokenAt ??= Date.now();
    this.assistant.text += delta;
    return { type: "text_delta", delta };
  }

  private toolBlock(call: { id: string; name: string }, parentToolUseId: string | null): { block: ToolCallBlock; created: boolean } {
    const existing = this.tools.get(call.id);
    if (existing) return { block: existing, created: false };
    const block: ToolCallBlock = {
      id: call.id,
      name: call.name,
      inputJson: "",
      status: "running",
      parentToolUseId,
      // Where in the reply text the call happened, so the UI interleaves text and tool rows.
      contentOffset: parentToolUseId ? undefined : this.assistant.text.length,
    };
    this.tools.set(call.id, block);
    (this.assistant.tools ??= []).push(block);
    return { block, created: true };
  }

  apply(ev: AgentSessionEvent): StreamEvent[] {
    switch (ev.type) {
      case "agent_start":
        return this.announced ? [{ type: "run_start", messageId: this.assistant.id }] : [];
      case "message_start": {
        const m = ev.message as { role: string; customType?: string; content?: unknown; details?: unknown };
        if (m.role === "assistant") {
          this.toolIdByContentIndex = new Map();
          return this.ensureAnnounced();
        }
        if (m.role === "user") {
          if (this.awaitingOwn === "user") {
            this.awaitingOwn = null;
            return [];
          }
          return this.takeInput(textOf(m.content));
        }
        const cause = m.role === "custom" ? RUN_CAUSES[m.customType ?? ""] : undefined;
        if (!cause) return [];
        const text = CAUSE_TEXT[cause]?.(m) ?? "";
        return this.awaitingOwn === "custom" ? this.ensureAnnounced(cause, text) : this.takeInput(text, cause);
      }
      case "message_update": {
        const e = ev.assistantMessageEvent;
        switch (e.type) {
          case "text_start": {
            const t = this.assistant.text;
            if (!t || t.endsWith("\n\n")) return [];
            return [this.appendText(t.endsWith("\n") ? "\n" : "\n\n")];
          }
          case "text_delta":
            return [this.appendText(e.delta)];
          case "thinking_delta":
            this.firstTokenAt ??= Date.now();
            this.assistant.thinking = (this.assistant.thinking ?? "") + e.delta;
            return [{ type: "thinking_delta", delta: e.delta }];
          case "toolcall_start": {
            const call = e.partial.content[e.contentIndex] as ToolCall;
            this.toolIdByContentIndex.set(e.contentIndex, call.id);
            const { block } = this.toolBlock(call, null);
            return [{ type: "tool_start", id: block.id, name: block.name, parentToolUseId: null, contentOffset: block.contentOffset }];
          }
          case "toolcall_delta": {
            const id = this.toolIdByContentIndex.get(e.contentIndex);
            const block = id ? this.tools.get(id) : undefined;
            if (!block) return [];
            block.inputJson += e.delta;
            return [{ type: "tool_input_delta", id: block.id, partialJson: e.delta }];
          }
          default:
            return [];
        }
      }
      case "message_end": {
        if (ev.message.role !== "assistant") return [];
        const msg = ev.message as AssistantMessage;
        this.model = msg.model;
        const u = msg.usage;
        this.totals.input += u.input;
        this.totals.output += u.output;
        this.totals.cacheRead += u.cacheRead;
        this.totals.cacheWrite += u.cacheWrite;
        this.totals.reasoning += u.reasoning ?? 0;
        this.totals.cost += u.cost.total;
        // A later success (pi's own auto-retry) clears an earlier failure, so the error reflects how the run ended.
        this.modelError = msg.stopReason === "error";
        this.error = this.modelError ? msg.errorMessage || "The model returned an error." : undefined;
        const answered = msg.content.some((p) => p.type === "toolCall" || (p.type === "text" && p.text.trim() !== ""));
        this.promptFilled = msg.stopReason === "length" && !answered ? u.input + u.cacheRead : null;
        const out: StreamEvent[] = [];
        for (const part of msg.content) {
          if (part.type !== "toolCall") continue;
          const { block } = this.toolBlock(part, null);
          block.input = part.arguments;
          block.inputJson = JSON.stringify(part.arguments, null, 2);
          out.push({ type: "tool_use_complete", id: block.id, name: block.name, input: part.arguments, parentToolUseId: null, contentOffset: block.contentOffset });
        }
        return out;
      }
      case "tool_execution_start": {
        // Model-issued calls are already known from the stream; only tool-issued (nested) calls are new here.
        if (!ev.parentToolCallId) return [];
        const { block, created } = this.toolBlock({ id: ev.toolCallId, name: ev.toolName }, ev.parentToolCallId);
        if (!created) return [];
        block.input = ev.args;
        block.inputJson = JSON.stringify(ev.args ?? {}, null, 2);
        return [
          { type: "tool_start", id: block.id, name: block.name, parentToolUseId: ev.parentToolCallId },
          { type: "tool_use_complete", id: block.id, name: block.name, input: ev.args ?? {}, parentToolUseId: ev.parentToolCallId },
        ];
      }
      case "tool_execution_update": {
        const block = this.tools.get(ev.toolCallId);
        if (!block) return [];
        block.progress = textOf(ev.partialResult?.content).slice(-MAX_TOOL_OUTPUT);
        return [{ type: "tool_progress", id: block.id, output: block.progress }];
      }
      case "tool_execution_end": {
        const block = this.tools.get(ev.toolCallId);
        const output = textOf(ev.result?.content).slice(0, MAX_TOOL_OUTPUT);
        if (block) {
          block.result = output;
          block.isError = ev.isError;
          block.status = ev.isError ? "error" : "done";
          delete block.progress;
        }
        return [{ type: "tool_result", id: ev.toolCallId, output, isError: ev.isError }];
      }
      case "auto_retry_start":
        return [{ type: "status", status: `retrying ${ev.attempt}/${ev.maxAttempts}` }];
      case "compaction_start":
        return [{ type: "status", status: "compacting" }];
      default:
        return [];
    }
  }

  finish(contextWindow: number): StreamEvent {
    for (const block of this.tools.values()) {
      if (block.status === "running") block.status = this.aborted ? "error" : "done";
    }
    const usage: MessageUsage | undefined = this.model
      ? {
          model: this.model,
          inputTokens: this.totals.input,
          outputTokens: this.totals.output,
          cacheReadTokens: this.totals.cacheRead,
          cacheCreationTokens: this.totals.cacheWrite,
          thinkingTokens: this.totals.reasoning,
          costUsd: this.totals.cost,
          durationMs: Date.now() - this.startedAt,
          ttftMs: this.firstTokenAt ? this.firstTokenAt - this.startedAt : null,
          contextWindow,
        }
      : undefined;
    this.assistant.usage = usage;
    if (this.promptFilled !== null && !this.error) this.error = noRoomError(this.promptFilled, contextWindow);
    this.assistant.error = this.aborted ? undefined : this.error;
    this.assistant.aborted = this.aborted || undefined;
    return { type: "run_end", messageId: this.assistant.id, usage, aborted: this.aborted || undefined, error: this.assistant.error };
  }
}

export class PiManager {
  private run: Run | null = null;
  private readonly unsubscribe: () => void;
  private updates: string[] = [];
  private flushQueued = false;
  private recoveryAttempt = 0;
  private recoveryTimer: NodeJS.Timeout | null = null;
  private lastOutcome: RunOutcome = { status: "completed", text: "" };
  private idleWaiters: Array<(o: RunOutcome) => void> = [];
  private readonly pendingProgress = new Map<string, StreamEvent>();
  private progressTimer: NodeJS.Timeout | null = null;
  private plan = false;
  private fullTools: string[] | null = null;
  lastActivity = Date.now();

  constructor(
    readonly host: SessionHost,
    private readonly session: AgentSession,
    private effort: EffortLevel,
  ) {
    this.unsubscribe = session.subscribe((ev) => this.onEvent(ev));
  }

  get record(): SessionRecord {
    return this.host.record;
  }

  get running(): boolean {
    return this.run !== null;
  }

  snapshot(): ChatMessage | null {
    return this.run?.snapshot() ?? null;
  }

  /** Resolves once no run is in flight and no recovery is scheduled, with how the last run ended. */
  idle(): Promise<RunOutcome> {
    if (!this.run && !this.recoveryTimer) return Promise.resolve(this.lastOutcome);
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /**
   * Moves the session onto the model its tier maps to now, after models.json changed. A running session switches at
   * its next model call, the moment a `model_tier` switch takes effect; an idle one uses it from its next run.
   */
  async syncModel(): Promise<void> {
    const want = sessionModel(this.host.models, this.record);
    const have = this.session.model;
    const same = (keys: Array<keyof typeof want>) => have !== undefined && keys.every((k) => have[k] === want[k]);
    if (same(["provider", "id", "baseUrl", "api", "reasoning", "contextWindow", "maxTokens"])) return;
    await this.session.setModel(want);
    this.session.setThinkingLevel(this.effort);
  }

  /** Appends a custom entry to the pi session file. */
  appendEntry(customType: string, data: unknown): void {
    this.session.sessionManager.appendCustomEntry(customType, data);
  }

  /** Starts a run when idle. While running, a prompt or follow-up waits for the run's end and a steer joins after the current turn. */
  async send(text: string, mode: SendMode, opts: SendOptions = {}): Promise<SendReceipt> {
    this.lastActivity = Date.now();
    this.cancelRecovery();
    if (opts.plan !== undefined) this.setPlan(opts.plan);
    const attachments = opts.attachments ?? [];
    const prompt = [withAttachmentNote(text, attachments), this.plan ? PLAN_NOTE : ""].filter(Boolean).join("\n\n");
    if (this.run) {
      // An ask_user call blocks the turn, so a queued message would wait forever behind it: skip the
      // questions and deliver the message right after the tool result instead.
      if (this.host.asks.pending) {
        this.host.asks.cancelAll("The owner skipped these questions and sent a message instead; it follows.");
        mode = "steer";
      }
      if (mode === "steer") {
        await this.session.steer(prompt, opts.images);
        return { queued: "steer" };
      }
      await this.session.followUp(prompt, opts.images);
      return { queued: "followUp" };
    }
    const user: ChatMessage = { id: newId(), role: "user", text, createdAt: now(), ...(attachments.length ? { attachments } : {}) };
    const run = new Run(this.chatAgentId(), user, "user");
    const assistant = run.assistant;
    this.run = run;
    this.persist(run, text || attachments[0]?.name || "");
    try {
      if (opts.tier && opts.tier !== this.record.tier) {
        await this.session.setModel(this.host.models.forTier(opts.tier));
        this.record.tier = opts.tier;
      }
      if (opts.effort && opts.effort !== this.effort) {
        this.session.setThinkingLevel(opts.effort);
        this.effort = opts.effort;
      }
    } catch (err) {
      this.fail(run, err);
      return { userMessage: user, assistantMessageId: assistant.id };
    }
    this.session.prompt(prompt, opts.images?.length ? { images: opts.images } : undefined).catch((err) => this.fail(run, err));
    return { userMessage: user, assistantMessageId: assistant.id };
  }

  /** Narrows the session's tools to PLAN_TOOLS, or gives the full set back. pi applies it from the next turn. */
  private setPlan(plan: boolean): void {
    if (plan === this.plan) return;
    this.fullTools ??= this.session.getActiveToolNames();
    this.plan = plan;
    this.session.setActiveToolsByName(plan ? this.fullTools.filter((t) => PLAN_TOOLS.has(t)) : this.fullTools);
  }

  /**
   * The steer backbone: every asynchronous result reaches this session as one line.
   * Lines queued in the same tick go out together as one hidden custom message, which pi steers into a
   * running session or uses to start a turn on an idle one.
   */
  notify(line: string): void {
    const clean = line.replace(/\s+/g, " ").trim().slice(0, MAX_UPDATE_CHARS);
    if (!clean) return;
    this.lastActivity = Date.now();
    this.updates.push(clean);
    if (this.updates.length > MAX_QUEUED_UPDATES) this.updates.splice(0, this.updates.length - MAX_QUEUED_UPDATES);
    if (this.flushQueued) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      const content = this.updates.splice(0).join("\n");
      if (!content) return;
      this.session
        .sendCustomMessage({ customType: AGENT_UPDATES, content, display: false }, { triggerTurn: true, deliverAs: "steer" })
        .catch((err) => console.error(`[bridge] agent update for ${this.record.id} failed`, err));
    });
  }

  /**
   * A turn Kestrel starts with a hidden custom message whose type names the run's cause (a trigger wake). Starts a
   * run when idle, so `idle` called right after waits for it; while a run is live, it follows that run.
   */
  wake(customType: string, content: string, details: unknown): void {
    this.lastActivity = Date.now();
    this.cancelRecovery();
    if (this.run) {
      this.session
        .sendCustomMessage({ customType, content, display: false, details }, { triggerTurn: true, deliverAs: "followUp" })
        .catch((err) => console.error(`[bridge] ${customType} for ${this.record.id} failed`, err));
      return;
    }
    const run = (this.run = new Run(this.chatAgentId(), { id: newId(), role: "user", text: "", createdAt: now() }, "custom"));
    this.session.sendCustomMessage({ customType, content, display: false, details }, { triggerTurn: true }).catch((err) => this.fail(run, err));
  }

  answer(toolCallId: string, answers: AskUserAnswer[]): "ok" | "unknown" | "mismatch" {
    this.lastActivity = Date.now();
    return this.host.asks.answer(toolCallId, answers);
  }

  async abort(): Promise<boolean> {
    const hadRecovery = this.cancelRecovery();
    if (!this.run) {
      if (hadRecovery) {
        this.lastOutcome = { ...this.lastOutcome, status: "stopped" };
        this.settleIdle();
      }
      return hadRecovery;
    }
    this.run.aborted = true;
    this.host.asks.cancelAll("The owner stopped the run before answering.");
    await this.session.abort();
    return true;
  }

  /** Closes the session. Anything waiting on `idle` gets a failed outcome carrying `reason`. */
  dispose(reason = "The session was closed before its turn settled."): void {
    this.cancelRecovery();
    if (this.progressTimer) clearTimeout(this.progressTimer);
    this.unsubscribe();
    this.session.dispose();
    if (this.idleWaiters.length) {
      this.lastOutcome = { status: "failed", text: "", error: reason };
      this.settleIdle();
    }
  }

  /** The persona the UI shows on reply rows, which the owner can change between runs. */
  private chatAgentId(): string {
    return getChat(this.record.id)?.agentId ?? this.record.agentId;
  }

  private onEvent(ev: AgentSessionEvent): void {
    this.lastActivity = Date.now();
    if (ev.type === "agent_start" && !this.run) {
      // A run Kestrel did not start through send: a custom message with triggerTurn. Its first
      // message_start names the cause, and only then is the run announced.
      this.run = new Run(this.chatAgentId(), { id: newId(), role: "user", text: "", createdAt: now() }, "custom");
      return;
    }
    const run = this.run;
    if (!run) return;
    if (ev.type === "agent_settled") {
      run.aborted ||= ev.aborted;
      this.close(run);
      return;
    }
    const before = run.rows.length;
    const out = run.apply(ev);
    for (const e of out) this.emit(e);
    const changed = out.some((e) => e.type === "run_start") || run.rows.length !== before || (ev.type === "message_end" && ev.message.role === "assistant");
    if (run.announced && changed) this.persist(run);
  }

  private close(run: Run): void {
    if (this.run !== run) return;
    this.run = null;
    for (const e of run.ensureAnnounced()) this.emit(e);
    const end = run.finish(this.session.model?.contextWindow ?? 0);
    this.persist(run);
    this.emit(end);
    this.recoverIfNeeded(run);
    const status = run.aborted ? "stopped" : run.error ? "failed" : "completed";
    this.lastOutcome = { status, text: this.session.getLastAssistantText() ?? "", ...(status === "failed" ? { error: run.error } : {}) };
    if (!this.recoveryTimer) this.settleIdle();
  }

  private settleIdle(): void {
    for (const resolve of this.idleWaiters.splice(0)) resolve(this.lastOutcome);
  }

  /** After a model error, wake the agent again with backoff, up to MAX_RECOVERY times in a row. */
  private recoverIfNeeded(run: Run): void {
    if (run.aborted || !run.modelError || this.recoveryAttempt >= MAX_RECOVERY) {
      this.recoveryAttempt = 0;
      return;
    }
    const attempt = ++this.recoveryAttempt;
    this.emit({ type: "status", status: `recovering ${attempt}/${MAX_RECOVERY}` });
    this.recoveryTimer = setTimeout(
      () => {
        this.recoveryTimer = null;
        this.session
          .sendCustomMessage({ customType: RECOVERY, content: RECOVERY_TEXT, display: false }, { triggerTurn: true })
          .catch((err) => {
            console.error(`[bridge] recovery for ${this.record.id} failed`, err);
            if (!this.run) this.settleIdle();
          });
      },
      Math.min(1500 * 2 ** (attempt - 1), 30_000),
    );
  }

  /** True when a scheduled recovery was dropped. */
  private cancelRecovery(): boolean {
    this.recoveryAttempt = 0;
    if (!this.recoveryTimer) return false;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    return true;
  }

  private fail(run: Run, err: unknown): void {
    if (this.run !== run) return;
    run.error = err instanceof Error ? err.message : String(err);
    this.close(run);
  }

  private emit(ev: StreamEvent): void {
    if (ev.type === "tool_progress") return this.emitProgress(ev);
    if (ev.type === "tool_result") this.pendingProgress.delete(ev.id);
    this.host.emit(ev);
  }

  /** The first update goes out at once; later ones within PROGRESS_MS wait, and only the newest per tool is sent. */
  private emitProgress(ev: Extract<StreamEvent, { type: "tool_progress" }>): void {
    if (this.progressTimer) {
      this.pendingProgress.set(ev.id, ev);
      return;
    }
    this.host.emit(ev);
    this.progressTimer = setTimeout(() => this.flushProgress(), PROGRESS_MS);
  }

  private flushProgress(): void {
    this.progressTimer = null;
    const due = [...this.pendingProgress.values()];
    this.pendingProgress.clear();
    if (!due.length) return;
    for (const ev of due) this.host.emit(ev);
    this.progressTimer = setTimeout(() => this.flushProgress(), PROGRESS_MS);
  }

  /** Writes this run's rows into the stored projection. Other fields (title, tier, ...) belong to the routes and tools, so the store re-reads first. */
  private persist(run: Run, firstPrompt?: string): void {
    this.host.update((p) => {
      if (firstPrompt !== undefined && p.messages.length === 0 && p.title === "New chat") {
        p.title = firstPrompt.replace(/\s+/g, " ").trim().slice(0, 56) || "New chat";
      }
      for (const row of run.rows) {
        const i = p.messages.findIndex((m) => m.id === row.id);
        if (i >= 0) p.messages[i] = row;
        else p.messages.push(row);
      }
      p.sessionFile = this.session.sessionFile ?? p.sessionFile ?? null;
    });
  }
}
