import { Popover } from "radix-ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { SWARM_THREAD_ORDER, type SwarmThreadState, type SwarmThread, type SwarmMonitorView, type SwarmMonitorWorkspace } from "../../../shared/swarm-monitor.js";
import type { CrewRun, CrewRunStatus, TaskRun } from "../../../shared/types.js";
import { cn, relativeTime } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { useCrew } from "../../store/crew.js";
import { ActorAvatar, usePeople, usePoll } from "../channels/people.js";
import { Badge, Dot } from "../ui/button.js";
import { Icon } from "../ui/icon.js";

// The swarm monitor: the chat's task chip with its
// popover, and the floating panel of every chat and channel thread that is working, waiting on the owner or just done.

const NO_RUNS: CrewRun[] = [];
const DOTS_SHOWN = 24;

type TaskState = { word: string; dot: string; tone: "active" | "pending" | "failed" | "neutral"; order: number };

const TASK_STATE: Record<CrewRunStatus, TaskState> = {
  failed: { word: "Failed", dot: "bg-fault", tone: "failed", order: 0 },
  running: { word: "Running", dot: "bg-verifier animate-pulse", tone: "active", order: 1 },
  queued: { word: "Queued", dot: "bg-frontier/80 animate-pulse", tone: "pending", order: 2 },
  stopped: { word: "Stopped", dot: "bg-frontier/80", tone: "pending", order: 3 },
  completed: { word: "Complete", dot: "bg-verifier/45", tone: "active", order: 4 },
  skipped: { word: "Skipped", dot: "bg-foreground/15", tone: "neutral", order: 5 },
};

const taskText = (t: TaskRun) => t.brief.replace(/^Task "[^"]*":\s*/, "").split("\n")[0].trim() || t.taskId;

export function SwarmControl({ chatId }: { chatId: string }) {
  const runs = useCrew((s) => s.byParent[chatId]) ?? NO_RUNS;
  const openRun = useApp((s) => s.openRun);
  const { nameOf } = usePeople();
  const [open, setOpen] = useState(false);
  const tasks = useMemo(
    () =>
      runs
        .filter((r): r is TaskRun => r.kind === "task")
        .sort((a, b) => TASK_STATE[a.status].order - TASK_STATE[b.status].order || b.createdAt.localeCompare(a.createdAt)),
    [runs],
  );
  const count = (...states: CrewRunStatus[]) => tasks.filter((t) => states.includes(t.status)).length;
  const active = count("running", "queued");
  const summary = active > 0 ? `${active} active` : tasks.length > 0 ? `${tasks.length} task${tasks.length === 1 ? "" : "s"}` : "Idle";

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label="Swarm control"
          className="group/swarm relative flex h-7 min-w-0 cursor-pointer items-center gap-2 rounded-keycap px-2 text-left outline-none transition-colors duration-150 ease-out-soft hover:bg-foreground/[0.04] focus-visible:bg-foreground/[0.04]"
        >
          <Icon name="waypoints" size={15} className="shrink-0 text-muted-foreground transition-colors group-hover/swarm:text-foreground" />
          <span className="truncate text-body font-medium text-foreground/80 transition-colors group-hover/swarm:text-foreground">Swarm</span>
          {tasks.length > 0 && (
            <span className="hidden items-center pl-1 @[24rem]/strip:flex">
              <span className="grid gap-[2px]" style={{ gridTemplateColumns: `repeat(${Math.ceil(Math.min(tasks.length, DOTS_SHOWN) / 2)}, 3px)` }}>
                {tasks.slice(0, DOTS_SHOWN).map((t) => (
                  <span key={t.id} title={t.taskId} className={cn("size-[3px] rounded-full transition-colors", TASK_STATE[t.status].dot)} />
                ))}
              </span>
              {tasks.length > DOTS_SHOWN && <span className="pl-1 text-micro k-num text-foreground/40">+{tasks.length - DOTS_SHOWN}</span>}
            </span>
          )}
          <Badge tone={active > 0 ? "active" : "neutral"} className="h-[20px] bg-surface-1">
            {active > 0 && <Dot tone="active" live />}
            {summary}
          </Badge>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="end"
          sideOffset={8}
          data-swarm-control
          className="k-overlay z-40 flex max-h-80 w-[480px] max-w-[calc(100vw-2rem)] animate-rise-in flex-col overflow-hidden rounded-overlay outline-none"
        >
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            <div className="sticky -top-1.5 z-10 -mx-1.5 -mt-1.5 mb-1 flex items-center gap-2 border-b border-border/60 bg-popover px-4 py-2.5">
              <Icon name="waypoints" size={15} className="shrink-0 text-muted-foreground" />
              <span className="text-body font-semibold text-foreground">Swarm control</span>
              <span className="text-micro k-num text-foreground/40">
                {tasks.length} task{tasks.length === 1 ? "" : "s"}
              </span>
              <span className="ml-auto flex items-center gap-2.5 text-micro font-medium k-num">
                {count("running") > 0 && <span className="text-verifier-ink">{count("running")} running</span>}
                {count("failed") > 0 && <span className="text-fault-ink">{count("failed")} failed</span>}
                {count("queued") > 0 && <span className="text-frontier-ink">{count("queued")} queued</span>}
                {count("completed") > 0 && <span className="text-verifier-ink/70">{count("completed")} complete</span>}
                {count("stopped", "skipped") > 0 && <span className="text-foreground/40">{count("stopped", "skipped")} stopped</span>}
              </span>
            </div>
            {tasks.length === 0 ? (
              <div className="px-3 py-8 text-center text-body leading-6 text-muted-foreground">No parallel tasks running.</div>
            ) : (
              tasks.map((t) => {
                const state = TASK_STATE[t.status];
                const name = nameOf("agent", t.agentId);
                return (
                  <button
                    key={t.id}
                    type="button"
                    data-swarm-task={t.taskId}
                    title={`${taskText(t)}: click to read its transcript`}
                    onClick={() => {
                      setOpen(false);
                      openRun(t.sessionId);
                    }}
                    className="flex min-h-12 w-full cursor-pointer items-center gap-3 rounded-keycap px-2.5 py-1.5 text-left transition-colors duration-150 ease-out-soft hover:bg-background"
                  >
                    <ActorAvatar kind="agent" id={t.agentId} name={name} size={24} />
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className={cn("size-1.5 shrink-0 rounded-full", state.dot)} />
                        <span className="truncate text-body font-medium text-foreground/85">{taskText(t)}</span>
                      </span>
                      <span className="mt-0.5 flex min-w-0 items-center gap-2.5 pl-3 text-micro text-muted-foreground">
                        <span className="truncate font-mono">{t.taskId}</span>
                        <span className="shrink-0">{name}</span>
                      </span>
                    </span>
                    <Badge tone={state.tone}>
                      {t.status === "running" && <Dot tone="active" live />}
                      {state.word}
                    </Badge>
                  </button>
                );
              })
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

const COLLAPSED = 3;
const EXPANDED = 8;

const THREAD_DOT: Record<SwarmThreadState, string> = {
  working: "animate-pulse bg-frontier",
  waiting: "bg-data",
  done: "bg-verifier",
  failed: "bg-fault",
  stopped: "bg-foreground/25",
};

const SUMMARY: Array<{ state: SwarmThreadState; one: string; many: string }> = [
  { state: "waiting", one: "needs you", many: "need you" },
  { state: "working", one: "working", many: "working" },
  { state: "done", one: "finished", many: "finished" },
  { state: "failed", one: "failed", many: "failed" },
];

function stateText(t: SwarmThread): string {
  if (t.state === "working") return t.activity ? `${t.activity.replace(/[.…]+$/, "")}…` : "working";
  return { waiting: "needs you", done: "finished", failed: "failed", stopped: "stopped" }[t.state];
}

export interface SwarmMonitorRow {
  workspace: SwarmMonitorWorkspace;
  thread: SwarmThread;
}

/** The rows of working threads. With `onHide` the panel shows a hide button, as the floating window does. */
export function SwarmMonitorPanel({ view, onOpen, onHide }: { view: SwarmMonitorView; onOpen: (row: SwarmMonitorRow) => void; onHide?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const rows = view.workspaces
    .flatMap((workspace) => workspace.threads.map((thread) => ({ workspace, thread })))
    .sort((a, b) => SWARM_THREAD_ORDER[a.thread.state] - SWARM_THREAD_ORDER[b.thread.state] || b.thread.since - a.thread.since);
  const shown = rows.slice(0, expanded ? EXPANDED : COLLAPSED);
  const hiddenCount = rows.length - shown.length;
  const several = view.workspaces.length > 1;
  const counts = SUMMARY.map(({ state, one, many }) => {
    const n = rows.filter((r) => r.thread.state === state).length;
    return n ? `${n} ${n === 1 ? one : many}` : "";
  }).filter(Boolean);

  return (
    <div data-swarm-panel className="p-3">
      <div className="k-overlay flex flex-col overflow-hidden rounded-plate p-1 font-sans text-popover-foreground">
        {shown.length > 0 && (
          <div className="flex flex-col">
            {shown.map(({ workspace, thread }) => {
              const text = stateText(thread);
              return (
                <button
                  key={thread.sessionId}
                  type="button"
                  data-swarm-thread={thread.sessionId}
                  data-state={thread.state}
                  onClick={() => onOpen({ workspace, thread })}
                  title={`${thread.agentName}${several ? ` in ${workspace.name}` : ""}: ${text}`}
                  className="group flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-keycap px-2 py-0.5 text-left outline-none transition-colors duration-100 hover:bg-background focus-visible:bg-background"
                >
                  <span aria-hidden className={cn("size-2 shrink-0 rounded-full", THREAD_DOT[thread.state])} />
                  <span className="flex min-w-0 flex-1 items-baseline gap-2">
                    <span className="min-w-0 max-w-[55%] shrink-0 truncate text-note font-medium text-foreground">{thread.title ?? `Chat with ${thread.agentName}`}</span>
                    <span className={thread.state === "waiting" ? "min-w-0 truncate text-note text-foreground/80" : "min-w-0 truncate text-note text-muted-foreground"}>
                      {thread.kind === "conversation" && thread.state !== "working" ? `${thread.agentName} ${text}` : text}
                    </span>
                  </span>
                  {several && <span className="hidden max-w-[64px] shrink-0 truncate text-micro text-muted-foreground group-hover:inline">{workspace.name}</span>}
                  <span className="shrink-0 text-micro k-num text-muted-foreground">{relativeTime(new Date(thread.since).toISOString())}</span>
                </button>
              );
            })}
            {hiddenCount > 0 && (
              <button
                type="button"
                onClick={() => setExpanded(true)}
                className="flex min-h-7 cursor-pointer items-center rounded-keycap pl-6 pr-2 text-left text-note text-muted-foreground outline-none transition-colors duration-100 hover:bg-background hover:text-foreground focus-visible:bg-background focus-visible:text-foreground"
              >
                and {hiddenCount} more
              </button>
            )}
          </div>
        )}
        {shown.length > 0 && <div className="my-1 h-0 border-t border-border/60" />}
        <div className="flex min-h-7 shrink-0 items-center gap-1.5 pl-2">
          <Icon name="waypoints" className="size-3.5 shrink-0 text-muted-foreground" />
          <span data-swarm-summary className="min-w-0 flex-1 truncate text-micro font-medium k-num text-muted-foreground">
            {counts.length ? counts.join(" · ") : "Nothing running"}
          </span>
          {onHide && (
            <button
              type="button"
              aria-label="Hide swarm monitor"
              onClick={onHide}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-keycap text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
            >
              <Icon name="x" className="size-3" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

const CHANNEL = "kestrel-swarm-monitor";
const LS_SWARM_MONITOR = "kestrel:swarm-monitor";
const POLL_MS = 3000;
export const SWARM_MONITOR_HASH = "#swarm-monitor";

type OpenMessage = { type: "open"; workspaceId: string; kind: SwarmThread["kind"]; sessionId: string };

/** The page the floating window shows (`/#swarm-monitor`): the panel alone, polling the bridge every 3 s. */
export function SwarmMonitorWindow() {
  const [view, setView] = useState<SwarmMonitorView>({ workspaces: [] });
  usePoll(async () => {
    const res = await fetch("/api/swarm/monitor");
    if (res.ok) setView((await res.json()) as SwarmMonitorView);
  }, POLL_MS);
  useEffect(() => {
    document.title = "Swarm monitor";
  }, []);
  const onOpen = useCallback(({ workspace, thread }: SwarmMonitorRow) => {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage({ type: "open", workspaceId: workspace.workspaceId, kind: thread.kind, sessionId: thread.sessionId } satisfies OpenMessage);
    channel.close();
  }, []);
  const onHide = useCallback(() => (window.parent !== window ? window.parent : window).close(), []);
  return (
    <main className="min-h-dvh bg-background text-foreground">
      <SwarmMonitorPanel view={view} onOpen={onOpen} onHide={onHide} />
    </main>
  );
}

interface PipHost {
  requestWindow(options: { width: number; height: number }): Promise<Window>;
  window: Window | null;
}

const pip = () => (window as unknown as { documentPictureInPicture?: PipHost }).documentPictureInPicture;
let floating: Window | null = null;

/** Opens the panel above every other app: a Document Picture-in-Picture window where the browser has one, else a popup. */
export async function floatSwarmMonitor(): Promise<void> {
  if (floating && !floating.closed) return;
  const host = pip();
  const src = `${location.origin}/${SWARM_MONITOR_HASH}`;
  if (host) {
    try {
      const win = await host.requestWindow({ width: 380, height: 240 });
      win.document.body.style.cssText = "margin:0;overflow:hidden";
      const frame = win.document.createElement("iframe");
      frame.src = src;
      frame.title = "Swarm monitor";
      frame.style.cssText = "border:0;display:block;width:100vw;height:100vh";
      win.document.body.append(frame);
      floating = win;
      return;
    } catch {
      // no picture-in-picture here (or no user gesture): fall back to a popup
    }
  }
  floating = window.open(src, "kestrel-swarm-monitor", "popup,width=380,height=260");
}

export function swarmMonitorFloats(): boolean {
  try {
    return localStorage.getItem(LS_SWARM_MONITOR) === "on";
  } catch {
    return false;
  }
}

export function setSwarmMonitorFloats(on: boolean): void {
  try {
    localStorage.setItem(LS_SWARM_MONITOR, on ? "on" : "off");
  } catch {
    // stays off
  }
  if (on) void floatSwarmMonitor();
  else if (floating && !floating.closed) floating.close();
}

/** Opens a monitor row's thread in the main window: its workspace first, then its chat or conversation. */
export async function openThread(workspaceId: string, kind: SwarmThread["kind"], sessionId: string): Promise<void> {
  const app = useApp.getState();
  if (app.activeWorkspaceId !== workspaceId) await app.selectWorkspace(workspaceId);
  if (kind === "chat") await app.openChat(sessionId);
  else app.openRun(sessionId);
}

/**
 * The main window's side: opens what a panel row names, and, when the owner turned the swarm monitor on, brings the panel back at
 * their first click after a reload (a browser opens a floating window only from a click).
 */
export function useSwarmMonitorHost(): void {
  useEffect(() => {
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = ({ data }: MessageEvent<OpenMessage>) => {
      if (data?.type === "open") void openThread(data.workspaceId, data.kind, data.sessionId);
    };
    return () => channel.close();
  }, []);
  useEffect(() => {
    if (!swarmMonitorFloats()) return;
    const once = () => void floatSwarmMonitor();
    document.addEventListener("pointerdown", once, { once: true, capture: true });
    return () => document.removeEventListener("pointerdown", once, { capture: true });
  }, []);
}
