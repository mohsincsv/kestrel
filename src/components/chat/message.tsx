import { memo, useEffect, useRef, useState } from "react";
import type { ChatMessage, ToolCallBlock } from "../../../shared/types.js";
import { cn } from "../../lib/utils.js";
import { Dot, IconBtn } from "../ui/button.js";
import { AgentFace } from "../ui/agent-face.js";
import { Icon } from "../ui/icon.js";
import { MessageAttachments } from "./attachments.js";
import { AgentsCall, isClaudeAgentCall, TaskCall } from "./crew-activity.js";
import { Markdown } from "./markdown.js";
import { ActivityGroup, PlanBlock, ThinkingRow } from "./tool-activity.js";

// The owner's message and the assistant's message.

function useCopied(ms: number): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return [
    copied,
    (text: string) => {
      void navigator.clipboard.writeText(text).catch(() => {});
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), ms);
    },
  ];
}

export const UserMessage = memo(function UserMessage({ message, workspaceId }: { message: ChatMessage; workspaceId?: string }) {
  const [copied, copy] = useCopied(1200);
  return (
    <div className="group/user flex flex-col items-end pb-2 pt-4">
      {message.attachments?.length ? <MessageAttachments attachments={message.attachments} workspaceId={workspaceId} /> : null}
      <div className="flex max-w-[85%] flex-col items-end gap-1">
        {message.text && (
          <div className="k-hairline whitespace-pre-wrap rounded-overlay rounded-br-chip px-4 py-2.5 text-body leading-5 text-foreground">
            {message.text}
          </div>
        )}
        <div className="flex items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-out-soft focus-within:opacity-100 group-hover/user:opacity-100">
          <IconBtn
            title={copied ? "Copied" : "Copy message"}
            aria-label={copied ? "Copied" : "Copy message"}
            onClick={() => copy(message.text)}
            className={cn(copied && "text-verifier-ink hover:text-verifier-ink")}
          >
            <Icon name="copy" />
          </IconBtn>
        </div>
      </div>
    </div>
  );
});

type Part = { kind: "text"; text: string; last: boolean } | { kind: "tools"; calls: ToolCallBlock[] };

/** Split reply text at each tool call's offset so text and tool rows interleave in order. */
function buildParts(msg: ChatMessage): Part[] {
  // ToolSearch only loads tool definitions; it's plumbing the owner never needs to see.
  const all = (msg.tools ?? []).filter((t) => t.name !== "ToolSearch");
  const ids = new Set(all.map((t) => t.id));
  const top = all.filter((t) => !t.parentToolUseId || !ids.has(t.parentToolUseId));
  const text = msg.text;
  const parts: Part[] = [];
  const pushText = (s: string) => {
    if (s.trim()) parts.push({ kind: "text", text: s, last: false });
  };
  const pushTool = (t: ToolCallBlock) => {
    const prev = parts[parts.length - 1];
    if (prev?.kind === "tools") prev.calls.push(t);
    else parts.push({ kind: "tools", calls: [t] });
  };
  if (top.every((t) => typeof t.contentOffset === "number")) {
    const sorted = top.map((t, i) => ({ t, i })).sort((a, b) => (a.t.contentOffset! - b.t.contentOffset!) || a.i - b.i);
    let cursor = 0;
    for (const { t } of sorted) {
      const off = Math.min(t.contentOffset!, text.length);
      pushText(text.slice(cursor, off));
      pushTool(t);
      cursor = Math.max(cursor, off);
    }
    pushText(text.slice(cursor));
  } else {
    pushText(text);
    top.forEach(pushTool);
  }
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (p.kind === "text") {
      p.last = i === parts.length - 1;
      break;
    }
  }
  return parts;
}

/** Runs of the same tool name merge into one row; different names break the run. */
function groupCalls(calls: ToolCallBlock[]): ToolCallBlock[][] {
  const groups: ToolCallBlock[][] = [];
  for (const c of calls) {
    const g = groups[groups.length - 1];
    const agentish = /^(task|agent|agents|tasks)$/i.test(c.name);
    if (g && !agentish && g[0].name === c.name) g.push(c);
    else groups.push([c]);
  }
  return groups;
}

function useRecentlyGrew(len: number, ms: number): boolean {
  const [recent, setRecent] = useState(false);
  const prev = useRef(len);
  useEffect(() => {
    if (len === prev.current) return;
    prev.current = len;
    setRecent(true);
    const t = window.setTimeout(() => setRecent(false), ms);
    return () => window.clearTimeout(t);
  }, [len, ms]);
  return recent;
}

export const AssistantMessage = memo(function AssistantMessage({
  message,
  isLast,
  running,
  agentId,
  agentName,
  onRetry,
}: {
  message: ChatMessage;
  isLast: boolean;
  running: boolean;
  agentId: string;
  agentName: string;
  onRetry?: () => void;
}) {
  const [copied, copy] = useCopied(1400);
  const [vote, setVote] = useState<"up" | "down" | null>(null);
  const streaming = isLast && running;
  const parts = buildParts(message);
  const caret = useRecentlyGrew(message.text.length, 1000) && streaming;
  const liveThinking = streaming && !message.text && !(message.tools ?? []).length;

  return (
    <div className="group/message flex flex-col items-start gap-1.5 py-3">
      <div className="mb-0.5 flex h-6 items-center gap-2">
        <AgentFace id={agentId} name={agentName} size={20} state={streaming ? "working" : "ready"} />
        <span className="text-body font-medium text-foreground">{agentName}</span>
        {streaming && <Dot tone="active" live />}
      </div>
      <div className="flex w-full flex-col gap-2.5">
        {message.thinking?.trim() && (
          <div className="flex w-full flex-col gap-1">
            <ThinkingRow text={message.thinking} live={liveThinking} />
          </div>
        )}
        {parts.map((p, i) =>
          p.kind === "text" ? (
            <div key={i} className="w-full max-w-[94%] text-body leading-[21px] text-foreground">
              <Markdown text={p.last && caret ? p.text.replace(/\n+$/, "") : p.text} streaming={streaming && p.last} />
              {p.last && caret && <span className="-mb-0.5 ml-0.5 inline-block h-4 w-[3px] animate-pulse rounded-full bg-foreground/60" />}
            </div>
          ) : (
            <div key={i} className="flex w-full flex-col gap-1">
              {groupCalls(p.calls).map((g) =>
                g[0].name === "update_plan" ? (
                  <PlanBlock key={g[0].id} call={g[g.length - 1]} />
                ) : g[0].name === "agents" || isClaudeAgentCall(g[0]) ? (
                  <AgentsCall key={g[0].id} call={g[0]} allTools={message.tools ?? []} />
                ) : g[0].name === "tasks" ? (
                  <TaskCall key={g[0].id} call={g[0]} />
                ) : (
                  <ActivityGroup key={g[0].id} calls={g} allTools={message.tools ?? []} />
                ),
              )}
            </div>
          ),
        )}
        {message.error && (
          <div
            role="alert"
            className="flex animate-rise-in items-start gap-2 rounded-plate border border-fault/25 bg-fault/[0.06] px-3 py-2 text-note text-fault-ink"
          >
            <Icon name="circle-alert" size={15} weight="fill" className="mt-0.5 shrink-0" />
            <span className="whitespace-pre-wrap break-words">{message.error}</span>
          </div>
        )}
        {message.aborted && !message.error && (
          <div className="flex items-center gap-2 text-note text-muted-foreground">
            <span className="size-1.5 shrink-0 rounded-full bg-frontier" />
            Stopped
          </div>
        )}
      </div>
      {!streaming && (message.text || (message.tools ?? []).length > 0) && (
        <div
          className={cn(
            "-ml-1 flex items-center transition-opacity duration-150 ease-out-soft",
            !isLast && "opacity-0 focus-within:opacity-100 group-hover/message:opacity-100",
          )}
        >
          <button
            type="button"
            aria-label={copied ? "Copied" : "Copy"}
            title={copied ? "Copied" : "Copy"}
            onClick={() => copy(message.text)}
            className="relative flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-keycap text-foreground/30 outline-none transition-[background-color,color,transform] duration-150 ease-out-soft hover:bg-foreground/[0.05] hover:text-foreground/80 active:scale-[0.94] focus-visible:ring-2 focus-visible:ring-ring/40 [&_svg]:size-[14px]"
          >
            {copied ? <Icon name="check" weight="bold" className="animate-pop text-verifier-ink" /> : <Icon name="copy" className="animate-pop" />}
          </button>
          {isLast && onRetry && (
            <IconBtn title="Retry" aria-label="Retry" onClick={onRetry}>
              <Icon name="rotate-cw" />
            </IconBtn>
          )}
          <IconBtn
            title="Good response"
            aria-pressed={vote === "up"}
            onClick={() => setVote((v) => (v === "up" ? null : "up"))}
            className={cn(vote === "up" && "text-verifier-ink hover:text-verifier-ink")}
          >
            <Icon name="thumbs-up" />
          </IconBtn>
          <IconBtn
            title="Bad response"
            aria-pressed={vote === "down"}
            onClick={() => setVote((v) => (v === "down" ? null : "down"))}
            className={cn(vote === "down" && "text-fault-ink hover:text-fault-ink")}
          >
            <Icon name="thumbs-down" />
          </IconBtn>
        </div>
      )}
    </div>
  );
});
