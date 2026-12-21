import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { MODEL_TIER_CONFIG } from "../shared/agents.js";
import { withAttachmentNote } from "../shared/attachments.js";
import { emitChatEvent } from "./chat-events.js";
import { buildRunSetup } from "./engine/crew.js";
import type {
  ChatMessage,
  ChatSession,
  ClaudeAuthStatus,
  EffortLevel,
  MessageAttachment,
  McpServerInfo,
  MessageUsage,
  ModelTier,
  PermissionMode,
  RateLimitInfo,
  StreamEvent,
  ToolCallBlock,
} from "../shared/types.js";
import { getChat, saveChat } from "./store.js";

const execFileAsync = promisify(execFile);

interface ActiveRun {
  child: ChildProcess;
  messageId: string;
  aborted: boolean;
  snapshot: () => ChatMessage;
  progress: (name: string, args: unknown, output: string) => void;
}

const activeRuns = new Map<string, ActiveRun>();

export function claudeRunSnapshot(chatId: string): ChatMessage | null {
  return activeRuns.get(chatId)?.snapshot() ?? null;
}

/** Kestrel's own tools reach Claude Code as `mcp__kestrel__<name>`; the chat stores and renders them under their pi names. */
const KESTREL_MCP = "mcp__kestrel__";
const toolName = (raw: string) => (raw.startsWith(KESTREL_MCP) ? raw.slice(KESTREL_MCP.length) : raw);

/** Arguments compared by value, whatever order their keys came in. */
function sameArgs(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(norm) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => x.localeCompare(y)).map(([k, w]) => [k, norm(w)])) : v;
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/**
 * A Kestrel tool's partial result while it runs (a python cell's output so far), from the bridge's tool route. An MCP call
 * does not carry Claude's tool_use id, so the update goes to the running call with this name and these arguments.
 */
export function claudeToolProgress(chatId: string, name: string, args: unknown, output: string): void {
  activeRuns.get(chatId)?.progress(name, args, output);
}

export interface RunEndInfo {
  chatId: string;
  aborted: boolean;
  error?: string;
  toolCount: number;
  textLength: number;
}
const runEndListeners = new Set<(info: RunEndInfo) => void>();
/** Called after every run finishes and is saved (goal loop, notifications). */
export function onRunEnd(cb: (info: RunEndInfo) => void): () => void {
  runEndListeners.add(cb);
  return () => runEndListeners.delete(cb);
}

export function getActiveChatIds(): Set<string> {
  return new Set(activeRuns.keys());
}

export function isChatRunning(chatId: string): boolean {
  return activeRuns.has(chatId);
}

export function abortChatRun(chatId: string): boolean {
  const run = activeRuns.get(chatId);
  if (!run) return false;
  run.aborted = true;
  if (!run.child.killed) {
    run.child.kill("SIGTERM");
  }
  return true;
}

export function resolveClaudeBinary(): string | null {
  const home = homedir();
  const candidates = [
    process.env.KESTREL_CLAUDE_BIN,
    join(home, ".bun", "bin", "claude"),
    join(home, ".local", "bin", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  try {
    const resolved = execFileSync("which", ["claude"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return resolved || null;
  } catch {
    return null;
  }
}

export async function getClaudeAuthStatus(): Promise<ClaudeAuthStatus> {
  const cliPath = resolveClaudeBinary();
  if (!cliPath) {
    return {
      installed: false,
      cliPath: null,
      cliVersion: null,
      loggedIn: false,
      authMethod: null,
      email: null,
      orgName: null,
      subscriptionType: null,
      planTier: null,
      loginExpiresAt: null,
      error: "Claude Code CLI not found. Install it with: npm i -g @anthropic-ai/claude-code",
    };
  }

  let cliVersion: string | null = null;
  try {
    const { stdout } = await execFileAsync(cliPath, ["--version"], {
      timeout: 5000,
    });
    cliVersion = stdout.trim();
  } catch {
    cliVersion = null;
  }

  try {
    const { stdout } = await execFileAsync(cliPath, ["auth", "status"], {
      timeout: 8000,
    });
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    return {
      installed: true,
      cliPath,
      cliVersion,
      loggedIn: Boolean(parsed.loggedIn),
      authMethod: typeof parsed.authMethod === "string" ? parsed.authMethod : null,
      email: typeof parsed.email === "string" ? parsed.email : null,
      orgName: typeof parsed.orgName === "string" ? parsed.orgName : null,
      subscriptionType:
        typeof parsed.subscriptionType === "string"
          ? parsed.subscriptionType
          : null,
      planTier: typeof parsed.planTier === "string" ? parsed.planTier : null,
      loginExpiresAt:
        typeof parsed.loginExpiresAt === "string" ? parsed.loginExpiresAt : null,
    };
  } catch (err) {
    return {
      installed: true,
      cliPath,
      cliVersion,
      loggedIn: false,
      authMethod: null,
      email: null,
      orgName: null,
      subscriptionType: null,
      planTier: null,
      loginExpiresAt: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function launchClaudeAuthLogin(): { started: boolean; message: string } {
  const cliPath = resolveClaudeBinary();
  if (!cliPath) {
    throw new Error("Claude Code CLI is not installed on this machine.");
  }
  const child = spawn(cliPath, ["auth", "login"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return {
    started: true,
    message:
      "Opened Claude subscription sign-in in your browser. Complete login there, then click Refresh Status.",
  };
}

function buildPermissionArgs(mode: PermissionMode): string[] {
  switch (mode) {
    case "auto":
      return ["--permission-mode", "auto"];
    case "acceptEdits":
      return ["--permission-mode", "acceptEdits"];
    case "plan":
      return ["--permission-mode", "plan"];
    case "dontAsk":
      return ["--permission-mode", "dontAsk"];
    case "restricted":
      return ["--restricted"];
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && "text" in item) {
          return String((item as { text?: unknown }).text ?? "");
        }
        return JSON.stringify(item);
      })
      .join("\n");
  }
  if (content == null) return "";
  return JSON.stringify(content, null, 2);
}

export interface RunTurnParams {
  chat: ChatSession;
  workspacePath: string;
  prompt: string;
  modelTier: ModelTier;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  /** Base URL of Kestrel's API, passed to the tool server. */
  apiUrl: string;
  /** Owner's first name if Kestrel config has none. */
  ownerFallback: string | null;
  /** Marks Kestrel-initiated prompts (goal continuations). */
  meta?: ChatMessage["meta"];
  /** Files the owner attached, already in the workspace; the prompt gets a note naming them. */
  attachments?: MessageAttachment[];
}

export function startChatTurn(params: RunTurnParams): {
  userMessage: ChatMessage;
  assistantMessageId: string;
} {
  const { chat, workspacePath, prompt, modelTier, effort, permissionMode } =
    params;

  if (activeRuns.has(chat.id)) {
    throw new Error("This chat already has an active response running.");
  }

  const cliPath = resolveClaudeBinary();
  if (!cliPath) {
    throw new Error("Claude Code CLI is not installed.");
  }

  const now = new Date().toISOString();
  const attachments = params.attachments ?? [];
  const userMessage: ChatMessage = {
    id: `msg-${randomUUID().slice(0, 10)}`,
    role: "user",
    text: prompt,
    createdAt: now,
    ...(params.meta ? { meta: params.meta } : {}),
    ...(attachments.length ? { attachments } : {}),
  };

  const assistantMessageId = `msg-${randomUUID().slice(0, 10)}`;
  const assistantMessage: ChatMessage = {
    id: assistantMessageId,
    role: "assistant",
    text: "",
    thinking: "",
    tools: [],
    createdAt: now,
    agentId: chat.agentId,
  };

  chat.modelTier = modelTier;
  chat.effort = effort;
  chat.permissionMode = permissionMode;
  if (chat.messages.length === 0 && chat.title === "New chat") {
    chat.title = (prompt || attachments[0]?.name || "").replace(/\s+/g, " ").trim().slice(0, 56) || "New chat";
  }
  chat.messages.push(userMessage, assistantMessage);
  chat.updatedAt = now;
  saveChat(chat);

  const cliModel = MODEL_TIER_CONFIG[modelTier].cliModel;
  // Lead persona, specialist crew, Kestrel's tool server and (by default) isolation
  // from the owner's global Claude setup. See server/engine/crew.ts.
  const setup = buildRunSetup({
    chatId: chat.id,
    workspacePath,
    apiUrl: params.apiUrl,
    ownerFallback: params.ownerFallback,
  });

  const args: string[] = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--forward-subagent-text",
    "--model",
    cliModel,
    "--effort",
    effort,
    ...buildPermissionArgs(permissionMode),
    ...setup.args,
  ];

  if (chat.claudeSessionId) {
    args.push("--resume", chat.claudeSessionId);
  }

  const child = spawn(cliPath, args, {
    cwd: workspacePath,
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const blockIndexToToolId = new Map<string, string>();
  const toolMap = new Map<string, ToolCallBlock>();
  // tool_progress goes out at most once per tool every 100 ms, newest output last, as the pi engine sends it.
  const progressTimers = new Map<string, NodeJS.Timeout>();
  const progressSent = new Map<string, string>();
  const flushProgress = (id: string) => {
    progressTimers.delete(id);
    const block = toolMap.get(id);
    if (block?.status !== "running" || block.progress === undefined || block.progress === progressSent.get(id)) return;
    progressSent.set(id, block.progress);
    emit({ type: "tool_progress", id, output: block.progress });
    progressTimers.set(id, setTimeout(() => flushProgress(id), 100));
  };
  const endProgress = (block: ToolCallBlock) => {
    clearTimeout(progressTimers.get(block.id));
    progressTimers.delete(block.id);
    delete block.progress;
  };
  const run: ActiveRun = {
    child,
    messageId: assistantMessageId,
    aborted: false,
    snapshot: () => ({
      ...assistantMessage,
      tools: Array.from(toolMap.values()).map((t) => ({ ...t })),
    }),
    progress(name, args, output) {
      const block = [...toolMap.values()].find((t) => t.status === "running" && t.name === name && t.input && sameArgs(t.input, args));
      if (!block) return;
      block.progress = output;
      if (!progressTimers.has(block.id)) flushProgress(block.id);
    },
  };
  activeRuns.set(chat.id, run);

  const emit = (ev: StreamEvent) => emitChatEvent(chat.id, ev);
  emit({ type: "run_start", messageId: assistantMessageId });

  child.stdin.write(withAttachmentNote(prompt, attachments), "utf8");
  child.stdin.end();

  let stderrBuf = "";
  let lineBuf = "";
  let finalUsage: MessageUsage | undefined;
  let capturedError: string | undefined;

  function persistSnapshot(): void {
    const latest = getChat(chat.id) ?? chat;
    const target = latest.messages.find((m) => m.id === assistantMessageId);
    if (target) {
      target.text = assistantMessage.text;
      target.thinking = assistantMessage.thinking;
      target.tools = Array.from(toolMap.values());
      target.usage = finalUsage;
      target.error = capturedError;
      target.aborted = run.aborted || undefined;
    }
    latest.claudeSessionId = chat.claudeSessionId;
    latest.runtimeMeta = chat.runtimeMeta;
    latest.updatedAt = new Date().toISOString();
    saveChat(latest);
  }

  function handleJsonLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = String(obj.type ?? "");
    const sessionId =
      typeof obj.session_id === "string" ? obj.session_id : null;
    if (sessionId && !chat.claudeSessionId) {
      chat.claudeSessionId = sessionId;
      chat.runtimeMeta.claudeSessionId = sessionId;
    }

    if (type === "system") {
      const subtype = String(obj.subtype ?? "");
      if (subtype === "init") {
        const mcpServers: McpServerInfo[] = Array.isArray(obj.mcp_servers)
          ? (obj.mcp_servers as Array<Record<string, unknown>>).map((s) => ({
              name: String(s.name ?? "unknown"),
              status: String(s.status ?? "unknown"),
              source: typeof s.source === "string" ? s.source : undefined,
            }))
          : [];
        const tools = Array.isArray(obj.tools)
          ? (obj.tools as unknown[]).map((t) => String(t))
          : [];
        const model = String(obj.model ?? cliModel);
        const perm = String(obj.permissionMode ?? permissionMode);
        chat.runtimeMeta = {
          ...chat.runtimeMeta,
          claudeSessionId: sessionId ?? chat.claudeSessionId,
          model,
          permissionMode: perm,
          tools,
          mcpServers,
        };
        emit({
          type: "init",
          claudeSessionId: sessionId ?? "",
          model,
          permissionMode: perm,
          tools,
          mcpServers,
        });
      } else if (subtype === "status" && typeof obj.status === "string") {
        emit({ type: "status", status: obj.status });
      }
      return;
    }

    if (type === "rate_limit_event") {
      const info = obj.rate_limit_info as Record<string, unknown> | undefined;
      if (info) {
        const windows = info.unifiedWindows as
          | Record<string, Record<string, unknown>>
          | undefined;
        const sevenDay = windows?.seven_day;
        const rateLimit: RateLimitInfo = {
          status: String(info.status ?? "allowed"),
          utilization:
            typeof sevenDay?.utilization === "number"
              ? sevenDay.utilization
              : null,
          resetsAt:
            typeof info.resetsAt === "number" ? info.resetsAt : null,
          rateLimitType:
            typeof info.rateLimitType === "string"
              ? info.rateLimitType
              : null,
        };
        chat.runtimeMeta.rateLimit = rateLimit;
        emit({ type: "rate_limit", rateLimit });
      }
      return;
    }

    if (type === "stream_event") {
      const ev = obj.event as Record<string, unknown> | undefined;
      if (!ev) return;
      const evType = String(ev.type ?? "");
      const parentToolUseId =
        typeof obj.parent_tool_use_id === "string"
          ? obj.parent_tool_use_id
          : null;

      const blockKey = `${parentToolUseId ?? "main"}:${Number(ev.index ?? -1)}`;
      if (evType === "content_block_start") {
        const blk = ev.content_block as Record<string, unknown> | undefined;
        // Separate consecutive top-level text blocks so they don't run together.
        if (
          blk &&
          blk.type === "text" &&
          !parentToolUseId &&
          assistantMessage.text &&
          !assistantMessage.text.endsWith("\n\n")
        ) {
          const sep = assistantMessage.text.endsWith("\n") ? "\n" : "\n\n";
          assistantMessage.text += sep;
          emit({ type: "text_delta", delta: sep });
        }
        if (blk && blk.type === "tool_use") {
          const toolId = String(blk.id ?? `tool-${randomUUID().slice(0, 8)}`);
          const name = toolName(String(blk.name ?? "Tool"));
          blockIndexToToolId.set(blockKey, toolId);
          // contentOffset = where in the reply text this call happened, so the
          // UI can interleave text and tool rows in order.
          const contentOffset = parentToolUseId ? undefined : assistantMessage.text.length;
          const block: ToolCallBlock = {
            id: toolId,
            name,
            inputJson: "",
            status: "running",
            parentToolUseId,
            contentOffset,
            startedAt: new Date().toISOString(),
          };
          toolMap.set(toolId, block);
          emit({ type: "tool_start", id: toolId, name, parentToolUseId, contentOffset, startedAt: block.startedAt });
        }
      } else if (evType === "content_block_delta") {
        const delta = ev.delta as Record<string, unknown> | undefined;
        if (!delta) return;
        const deltaType = String(delta.type ?? "");
        // Subagent text/thinking (forwarded with --forward-subagent-text) is not
        // part of the main reply; the subagent's result arrives as a tool_result.
        if (parentToolUseId && (deltaType === "thinking_delta" || deltaType === "text_delta")) {
          return;
        }
        if (deltaType === "thinking_delta" && typeof delta.thinking === "string") {
          assistantMessage.thinking =
            (assistantMessage.thinking ?? "") + delta.thinking;
          emit({ type: "thinking_delta", delta: delta.thinking });
        } else if (deltaType === "text_delta" && typeof delta.text === "string") {
          assistantMessage.text += delta.text;
          emit({ type: "text_delta", delta: delta.text });
        } else if (
          deltaType === "input_json_delta" &&
          typeof delta.partial_json === "string"
        ) {
          const toolId = blockIndexToToolId.get(blockKey);
          if (toolId) {
            const existing = toolMap.get(toolId);
            if (existing) {
              existing.inputJson += delta.partial_json;
            }
            emit({
              type: "tool_input_delta",
              id: toolId,
              partialJson: delta.partial_json,
            });
          }
        }
      }
      return;
    }

    if (type === "assistant") {
      const asstParent =
        typeof obj.parent_tool_use_id === "string" ? obj.parent_tool_use_id : null;
      const msg = obj.message as Record<string, unknown> | undefined;
      const content = Array.isArray(msg?.content)
        ? (msg?.content as Array<Record<string, unknown>>)
        : [];
      for (const blk of content) {
        if (blk.type === "tool_use") {
          const toolId = String(blk.id ?? "");
          const name = toolName(String(blk.name ?? "Tool"));
          const input =
            blk.input && typeof blk.input === "object"
              ? (blk.input as Record<string, unknown>)
              : {};
          const existing = toolMap.get(toolId);
          if (existing) {
            existing.input = input;
            existing.inputJson = JSON.stringify(input, null, 2);
          } else {
            toolMap.set(toolId, {
              id: toolId,
              name,
              inputJson: JSON.stringify(input, null, 2),
              input,
              status: "running",
              parentToolUseId: asstParent,
              contentOffset: asstParent ? undefined : assistantMessage.text.length,
              startedAt: new Date().toISOString(),
            });
          }
          emit({
            type: "tool_use_complete",
            id: toolId,
            name,
            input,
            parentToolUseId: asstParent,
            contentOffset: toolMap.get(toolId)?.contentOffset,
          });
        }
      }
      return;
    }

    if (type === "user") {
      const msg = obj.message as Record<string, unknown> | undefined;
      const content = Array.isArray(msg?.content)
        ? (msg?.content as Array<Record<string, unknown>>)
        : [];
      for (const blk of content) {
        if (blk.type === "tool_result") {
          const toolUseId = String(blk.tool_use_id ?? "");
          const isError = Boolean(blk.is_error);
          const output = extractToolResultText(blk.content).slice(0, 24000);
          const existing = toolMap.get(toolUseId);
          if (existing) {
            existing.result = output;
            existing.isError = isError;
            existing.status = isError ? "error" : "done";
            existing.endedAt = new Date().toISOString();
            endProgress(existing);
          }
          emit({ type: "tool_result", id: toolUseId, output, isError, endedAt: existing?.endedAt });
        }
      }
      return;
    }

    if (type === "result") {
      const usageObj = obj.usage as Record<string, unknown> | undefined;
      const modelUsageMap = obj.modelUsage as
        | Record<string, Record<string, unknown>>
        | undefined;
      // modelUsage lists every model the turn touched (helpers like Haiku
      // included). Prefer the session's own model, else the heaviest writer.
      const usageKeys = modelUsageMap ? Object.keys(modelUsageMap) : [];
      const sessionModel = chat.runtimeMeta.model;
      const firstModelKey =
        (sessionModel && usageKeys.find((k) => k.startsWith(sessionModel))) ||
        usageKeys.sort(
          (a, b) =>
            Number(modelUsageMap?.[b]?.outputTokens ?? 0) -
            Number(modelUsageMap?.[a]?.outputTokens ?? 0),
        )[0] ||
        null;
      const firstModel = firstModelKey ? modelUsageMap?.[firstModelKey] : null;
      const outDetails = usageObj?.output_tokens_details as
        | Record<string, unknown>
        | undefined;

      finalUsage = {
        model: firstModelKey ?? chat.runtimeMeta.model ?? cliModel,
        inputTokens: Number(usageObj?.input_tokens ?? 0),
        outputTokens: Number(usageObj?.output_tokens ?? 0),
        cacheReadTokens: Number(usageObj?.cache_read_input_tokens ?? 0),
        cacheCreationTokens: Number(usageObj?.cache_creation_input_tokens ?? 0),
        thinkingTokens: Number(outDetails?.thinking_tokens ?? 0),
        costUsd: Number(obj.total_cost_usd ?? 0),
        durationMs: Number(obj.duration_ms ?? 0),
        ttftMs: typeof obj.ttft_ms === "number" ? obj.ttft_ms : null,
        contextWindow: Number(firstModel?.contextWindow ?? 200000),
      };

      if (Boolean(obj.is_error)) {
        capturedError =
          typeof obj.result === "string" && obj.result.trim()
            ? obj.result.trim()
            : "Claude returned an error result.";
      } else if (!assistantMessage.text && typeof obj.result === "string") {
        assistantMessage.text = obj.result;
        emit({ type: "text_delta", delta: obj.result });
      }
    }
  }

  child.stdout.on("data", (chunk: Buffer) => {
    lineBuf += chunk.toString("utf8");
    const lines = lineBuf.split("\n");
    lineBuf = lines.pop() ?? "";
    for (const line of lines) {
      handleJsonLine(line);
    }
  });

  child.stderr.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
  });

  child.on("error", (err) => {
    capturedError = err.message;
  });

  child.on("close", (code) => {
    if (lineBuf.trim()) {
      handleJsonLine(lineBuf);
    }
    for (const tool of toolMap.values()) {
      endProgress(tool);
      if (tool.status === "running") {
        tool.status = run.aborted ? "error" : "done";
        tool.endedAt = new Date().toISOString();
      }
    }
    if (!run.aborted && code !== 0 && !capturedError) {
      capturedError =
        stderrBuf.trim().slice(0, 600) ||
        `Claude CLI exited with code ${code ?? "unknown"}`;
    }
    activeRuns.delete(chat.id);
    persistSnapshot();
    emit({
      type: "run_end",
      messageId: assistantMessageId,
      usage: finalUsage,
      aborted: run.aborted || undefined,
      error: capturedError,
    });
    const info: RunEndInfo = {
      chatId: chat.id,
      aborted: run.aborted,
      error: capturedError,
      toolCount: toolMap.size,
      textLength: assistantMessage.text.length,
    };
    for (const cb of runEndListeners) {
      try {
        cb(info);
      } catch (err) {
        console.error("[kestrel] run-end listener failed", err);
      }
    }
  });

  return { userMessage, assistantMessageId };
}
