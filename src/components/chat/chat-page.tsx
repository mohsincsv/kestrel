import { useVirtualizer } from "@tanstack/react-virtual";
import { type DragEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage, ChatSession, RunCause } from "../../../shared/types.js";
import { api } from "../../lib/api.js";
import { useActiveWorkspace, useApp } from "../../store/app.js";
import { useCrewPolling } from "../../store/crew.js";
import { SwarmControl } from "../swarm/swarm-monitor.js";
import { SwarmGraphToggle, ChatSwarmGraph } from "../swarm/chat-swarm-graph.js";
import { AgentFace } from "../ui/agent-face.js";
import { Icon } from "../ui/icon.js";
import { Composer, type ComposerHandle } from "./composer.js";
import { ComposerStatus, latestPlan } from "./composer-status.js";
import { TaskBanner, WaitingRow } from "./crew-activity.js";
import { CrewControl } from "./crew-control.js";
import { AskUserCard, CauseRow, QuestionCard } from "./crew-ui.js";
import { LocalModelHint } from "./local-model-hint.js";
import { AssistantMessage, UserMessage } from "./message.js";

// The chat page: the message list, the empty state and the composer.

const STICKY_PX = 96;
const NO_QUEUE: string[] = [];

function estimate(m: ChatMessage | undefined): number {
  if (!m) return 180;
  const lines = m.text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 84)), 0);
  const est = lines * 22 + (m.tools?.length ?? 0) * 44 + (m.role === "user" ? 64 : 76);
  return Math.max(m.role === "user" ? 60 : 120, est);
}

function WorkingRow({ agentId, agentName }: { agentId: string; agentName: string }) {
  return (
    <div role="status" aria-live="polite" className="flex h-11 animate-fade-in items-center gap-2.5 pl-1">
      <span className="relative flex size-5 shrink-0 items-center justify-center" aria-hidden>
        <span className="absolute inset-0 animate-ping rounded-full bg-foreground/15 [animation-duration:1.6s]" />
        <AgentFace id={agentId} name={agentName} size={16} state="working" />
      </span>
      <span className="shimmer-text text-body">{agentName} is working…</span>
    </div>
  );
}

function Sweep({ flip }: { flip?: boolean }) {
  return (
    <span className={`relative h-px min-w-6 flex-1 overflow-hidden bg-border${flip ? " -scale-x-100" : ""}`}>
      <span className="absolute inset-y-0 left-0 w-1/3 animate-progress-sweep bg-gradient-to-r from-transparent via-foreground/35 to-transparent [animation-duration:2.6s] motion-reduce:hidden" />
    </span>
  );
}

function CompactingRow({ seconds }: { seconds: number }) {
  return (
    <div role="status" aria-live="polite" className="flex min-h-11 animate-fade-in items-center gap-3 py-2">
      <Sweep />
      <span className="flex max-w-[60ch] items-center gap-2 text-center text-body">
        <span className="shimmer-text">Compacting the conversation</span>
        {seconds >= 4 && (
          <span className="shrink-0 k-num text-foreground/35">
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
          </span>
        )}
      </span>
      <Sweep flip />
    </div>
  );
}

function useTick(active: boolean): number {
  const [, set] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => set((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [active]);
  return Date.now();
}

function MessageList({ chat, agentName }: { chat: ChatSession; agentName: string }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [sticky, setSticky] = useState(true);
  const send = useApp((s) => s.send);
  const answer = useApp((s) => s.answer);
  const status = useApp((s) => s.liveStatus[chat.id]);
  const startedAt = useApp((s) => s.runStartedAt[chat.id]);
  const now = useTick(Boolean(chat.running));
  const messages = chat.messages;
  const last = messages[messages.length - 1];
  const lastEmpty = last?.role === "assistant" && !last.text && !(last.tools?.length ?? 0);

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => estimate(messages[i]),
    getItemKey: (i) => messages[i].id,
    anchorTo: "end",
    followOnAppend: true,
    scrollEndThreshold: STICKY_PX,
    overscan: 8,
  });

  const toBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    if (smooth) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    else el.scrollTop = el.scrollHeight;
  }, []);

  // Keep pinned to the bottom while content grows, unless the reader scrolled up.
  const contentKey = `${messages.length}:${last?.text.length ?? 0}:${last?.tools?.length ?? 0}:${last?.thinking?.length ?? 0}:${chat.running}:${chat.pendingQuestion?.id ?? ""}`;
  useLayoutEffect(() => {
    if (sticky) toBottom();
  }, [contentKey, sticky, toBottom]);
  useLayoutEffect(() => {
    toBottom();
    setSticky(true);
  }, [chat.id, toBottom]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setSticky(el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_PX);
  };

  const lastUserIndex = messages.map((m) => m.role).lastIndexOf("user");
  const retry = lastUserIndex >= 0 ? () => void send(chat.id, messages[lastUserIndex].text) : undefined;
  const compacting = chat.running && status === "compacting";
  const showWorking = chat.running && !compacting && lastEmpty;

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={scrollRef} onScroll={onScroll} className="hide-scrollbar h-full overflow-y-auto">
        <div className="px-4 @min-[40rem]:px-6">
          <div className="mx-auto w-full max-w-[820px] py-5">
            <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((v) => {
                const m = messages[v.index];
                return (
                  <div key={v.key} ref={virtualizer.measureElement} data-index={v.index} className="absolute left-0 top-0 w-full" style={{ transform: `translateY(${v.start}px)` }}>
                    {m.role === "user" ? (
                      m.meta ? <CauseRow message={m as ChatMessage & { meta: { kind: RunCause } }} sessionId={chat.id} /> : <UserMessage message={m} workspaceId={chat.workspaceId} />
                    ) : (lastEmpty && v.index === messages.length - 1 && !m.thinking?.trim() && !m.error) ? null : (
                      <AssistantMessage
                        message={m}
                        isLast={v.index === messages.length - 1}
                        running={Boolean(chat.running)}
                        agentId={chat.agentId}
                        agentName={agentName}
                        onRetry={v.index === messages.length - 1 && !chat.running ? retry : undefined}
                      />
                    )}
                  </div>
                );
              })}
            </div>
            {showWorking && <WorkingRow agentId={chat.agentId} agentName={agentName} />}
            {chat.running && !showWorking && !compacting && !chat.pendingQuestion && <WaitingRow message={last} />}
            {chat.pendingQuestion && "toolCallId" in chat.pendingQuestion ? (
              <AskUserCard key={chat.pendingQuestion.id} ask={chat.pendingQuestion} onSubmit={(answers) => answer(chat.id, answers)} />
            ) : (
              chat.pendingQuestion && !chat.running && <QuestionCard question={chat.pendingQuestion} onAnswer={(t) => void send(chat.id, t)} />
            )}
            {compacting && <CompactingRow seconds={startedAt ? Math.floor((now - startedAt) / 1000) : 0} />}
          </div>
        </div>
      </div>
      {!sticky && (
        <button
          type="button"
          title="Scroll to bottom"
          aria-label="Scroll to bottom"
          onClick={() => toBottom(true)}
          className="k-keycap absolute bottom-3 right-4 inline-flex size-8 animate-pop-in items-center justify-center rounded-full text-muted-foreground transition-[color,border-color] duration-150 ease-out-soft hover:border-border-strong hover:text-foreground focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/30"
        >
          <Icon name="arrow-down" weight="bold" size={15} />
        </button>
      )}
    </div>
  );
}

/** Files dragged over the chat (the drop overlay). */
function DropOverlay({ agentName }: { agentName: string }) {
  return (
    <div className="pointer-events-none absolute inset-3 z-50 flex animate-fade-in items-center justify-center rounded-overlay border-2 border-dashed border-border-strong bg-surface-1/60 backdrop-blur-[2px]" data-drop-overlay>
      <div className="flex flex-col items-center gap-1">
        <span className="k-heading text-foreground">Drop files to attach</span>
        <span className="text-body text-muted-foreground">Each file is copied into this workspace for {agentName} to open</span>
      </div>
    </div>
  );
}

const hasFiles = (e: DragEvent) => [...e.dataTransfer.types].includes("Files");

/** Empty state: dot-grid backdrop + hero avatar above the docked composer . */
function DotGrid() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 animate-appear overflow-hidden"
      style={{
        backgroundImage: "conic-gradient(at 2px 2px, transparent 75%, color-mix(in oklab, var(--foreground) var(--kestrel-dot, 5%), transparent) 0)",
        backgroundSize: "12px 12px",
      }}
    />
  );
}

export function ChatPage({ chatId }: { chatId: string }) {
  const chat = useApp((s) => s.chats[chatId]);
  const workspaceId = useApp((s) => s.activeWorkspaceId);
  const workspace = useActiveWorkspace();
  const autonomy = useApp((s) => s.composerDefaults.autonomy);
  const startedAt = useApp((s) => s.runStartedAt[chatId]);
  const composer = useRef<ComposerHandle>(null);
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  const agents = useApp((s) => s.agents);
  const send = useApp((s) => s.send);
  const abort = useApp((s) => s.abort);
  const update = useApp((s) => s.updateChatSettings);
  const queued = useApp((s) => s.queued[chatId]) ?? NO_QUEUE;
  const queue = useApp((s) => s.queue);
  const recallQueued = useApp((s) => s.recallQueued);
  // Re-read the chat's crew runs whenever a turn starts or ends or a crew tool call reports (store/crew.ts).
  const crewNudge = useApp((s) => {
    const c = s.chats[chatId];
    if (!c) return "";
    let n = 0;
    for (const m of c.messages) for (const t of m.tools ?? []) if ((t.name === "agents" || t.name === "tasks") && t.result) n++;
    return `${c.messages.length}:${n}`;
  });
  useCrewPolling(chatId, Boolean(chat?.running), crewNudge);
  // The swarm graph toggle lives in page state: off whenever a chat opens.
  const [graphFor, setGraphFor] = useState<string | null>(null);

  if (!chat) {
    return (
      <div className="flex h-full animate-appear flex-col items-center justify-center gap-4" role="status">
        <Icon name="loader-2" size={22} className="animate-spin text-muted-foreground" />
        <span className="text-body text-muted-foreground">Fetching history…</span>
      </div>
    );
  }

  const agentName = agents.find((a) => a.id === chat.agentId)?.name ?? "Claude";
  const empty = chat.messages.length === 0;
  const lastUser = [...chat.messages].reverse().find((m) => m.role === "user")?.text ?? null;
  const lastUsage = [...chat.messages].reverse().find((m) => m.usage)?.usage;
  const graphOpen = graphFor === chat.id;
  const goalControls = {
    pause: () => void api.goalAction(chat.id, "pause"),
    resume: () => void api.goalAction(chat.id, "resume"),
    drop: () => void api.goalAction(chat.id, "drop"),
    stop: () => void abort(chat.id),
  };
  const drag = {
    onDragEnter: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepth.current++;
      setDragging(true);
    },
    onDragOver: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragging(false);
    },
    onDrop: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      composer.current?.attach([...e.dataTransfer.files]);
    },
  };

  return (
    <div className="kestrel-pane relative flex h-full flex-col" data-chat={chat.id} {...drag}>
      {dragging && <DropOverlay agentName={agentName} />}
      <TaskBanner chatId={chat.id} />
      <div className="relative flex min-h-0 flex-1 flex-col">
        {graphOpen ? (
          <>
            <div className="absolute inset-0">
              <ChatSwarmGraph chat={chat} agentName={agentName} />
            </div>
            <div className="pointer-events-none min-h-0 flex-1" />
          </>
        ) : (
          <>
            {empty && <DotGrid />}
            {empty ? <div className="pointer-events-none min-h-0 flex-1" /> : <MessageList chat={chat} agentName={agentName} />}
          </>
        )}
        <div className="relative z-10 shrink-0 px-4 pb-4 pt-1 @min-[40rem]:px-6">
          <div className="mx-auto w-full max-w-[820px]">
            <div data-swarm-wall className="relative">
              {empty && !graphOpen && (
                <div className="pointer-events-none absolute bottom-full left-8 z-10 inline-flex translate-y-[8px] animate-rise-in" data-hero-avatar>
                  <AgentFace id={chat.agentId} name={agentName} size={48} />
                </div>
              )}
              <Composer
                ref={composer}
                workspaceId={workspaceId}
                workspaceName={workspace?.name ?? null}
                engine={chat.engine}
                running={Boolean(chat.running)}
                agentName={agentName}
                modelTier={chat.modelTier}
                effort={chat.effort}
                permissionMode={chat.permissionMode}
                autonomy={autonomy}
                contextWindow={lastUsage?.contextWindow ?? null}
                queued={queued}
                lastUserText={lastUser}
                onSend={(t, attachments) => void send(chat.id, t, attachments)}
                onQueue={(t) => queue(chat.id, t)}
                onRecallQueued={() => recallQueued(chat.id)}
                onStop={() => void abort(chat.id)}
                onSettings={(p) => void update(chat.id, p)}
                canSwitchEngine={empty && !chat.running}
                autoFocusKey={chat.id}
                status={<ComposerStatus goal={chat.goal ?? null} plan={latestPlan(chat.messages)} messages={chat.messages} running={Boolean(chat.running)} startedAt={startedAt} controls={goalControls} />}
                tools={empty ? undefined : <SwarmGraphToggle active={graphOpen} onToggle={() => setGraphFor(graphOpen ? null : chat.id)} />}
                footer={empty ? undefined : <CrewControl chat={chat} leadName={agentName} />}
                footerEnd={empty ? undefined : <SwarmControl chatId={chat.id} />}
              />
            </div>
            {empty && chat.engine === "pi" && <LocalModelHint />}
          </div>
        </div>
      </div>
    </div>
  );
}
