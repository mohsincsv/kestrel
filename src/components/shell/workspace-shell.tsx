import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import type { SessionKind } from "../../../shared/types.js";
import { cn } from "../../lib/utils.js";
import { type Surface, tabView, useApp, viewTabKey } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { useChannels } from "../../store/channels.js";
import { findRunBySession, runIsActive, useCrew } from "../../store/crew.js";
import { ChannelPage } from "../channels/channel-page.js";
import { AgentPage } from "../agents/agent-page.js";
import { IssuesPage } from "../channels/issues-page.js";
import { ActorAvatar, usePeople } from "../channels/people.js";
import { ChatPage } from "../chat/chat-page.js";
import { RunPage } from "../chat/run-page.js";
import { DocTab } from "../docs/doc-tab.js";
import { BudgetPage } from "../budget/budget-page.js";
import { FeedPage } from "../feed/feed-page.js";
import { GatesPage } from "../gates/gates-page.js";
import { NotebooksPage } from "../notebooks/notebooks-page.js";
import { ProgramPage } from "../programs/program-page.js";
import { ProgramsPage } from "../programs/programs-page.js";
import { RunsPage } from "../runs/runs-page.js";
import { SwarmRunPage } from "../runs/swarm-run-page.js";
import { Icon } from "../ui/icon.js";
import { IconButton, modKey, Tooltip } from "../ui/primitives.js";
import { Sidebar } from "./sidebar.js";

// The workspace shell: sidebar, tab bar and the work area.

const SettingsPage = lazy(() => import("../settings/settings-page.js").then((m) => ({ default: m.SettingsPage })));
const DocPage = lazy(() => import("../docs/doc-page.js").then((m) => ({ default: m.DocPage })));

const SIDEBAR_HIDDEN_KEY = "kestrel:sidebar-hidden";

function statusDot(running?: boolean, hasMessages?: boolean): string {
  if (running) return "bg-frontier animate-pulse";
  if (hasMessages) return "bg-verifier";
  return "bg-foreground/25";
}

function Tab({ title, active, dot, onSelect, onClose, icon, avatar }: { title: string; active: boolean; dot?: string; onSelect: () => void; onClose?: () => void; icon?: string; avatar?: ReactNode }) {
  const placeholder = !title.trim() || title.trim().toLowerCase() === "new chat";
  return (
    <div
      onClick={onSelect}
      onAuxClick={(e) => e.button === 1 && onClose?.()}
      className={cn(
        "group relative flex k-tab max-w-[150px] shrink-0 cursor-pointer items-center rounded-t-keycap border border-b-0 outline-none transition-[background-color,border-color,color] duration-100 ease-snap @min-[40rem]:max-w-[240px]",
        active
          ? "-mb-px h-[calc(var(--tab-h)+1px)] border-border bg-surface-1 font-medium text-foreground before:absolute before:inset-x-0 before:-top-px before:h-[2px] before:rounded-t-keycap before:bg-frontier"
          : "border-transparent text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
      )}
    >
      <div className={cn("flex h-full min-w-0 flex-1 items-center gap-2 pl-2.5 text-left", onClose ? "pr-1" : "pr-2.5")} title={title}>
        {icon ? <Icon name={icon} className="size-3.5 shrink-0" /> : <span className={cn("size-1.5 shrink-0 rounded-full", dot)} />}
        {avatar}
        <span className={cn("min-w-0 truncate pr-0.5 text-body", placeholder && !icon ? "text-muted-foreground" : active ? "font-medium text-foreground" : "text-inherit")}>
          {placeholder && !icon ? "New chat" : title}
        </span>
      </div>
      {onClose && (
        <button
          type="button"
          aria-keyshortcuts="Control+W Meta+W"
          title={`Close tab (${modKey("W")})`}
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          className="mr-1 flex size-5 shrink-0 items-center justify-center rounded-full text-foreground/0 transition-colors duration-150 hover:bg-foreground/[0.06] hover:!text-foreground focus-visible:text-foreground/40 group-hover:text-foreground/40"
        >
          <Icon name="x" weight="bold" size={11} />
        </button>
      )}
    </div>
  );
}

const SURFACE_TAB: Record<Surface, { title: string; icon: string }> = {
  runs: { title: "Swarm runs", icon: "orbit" },
  gates: { title: "Gates", icon: "shield-check" },
  notebooks: { title: "Notebooks", icon: "book-open" },
  feed: { title: "Feed", icon: "messages-square" },
  budget: { title: "Models and budget", icon: "coins" },
};

/** A program's tab, named for the program once it is loaded. */
function ProgramTab({ programId, active, onSelect, onClose }: { programId: string; active: boolean; onSelect: () => void; onClose: () => void }) {
  const name = useSwarm((s) => s.programs?.find((p) => p.id === programId)?.name ?? s.details[programId]?.name);
  return <Tab title={name ?? programId} icon="target" active={active} onSelect={onSelect} onClose={onClose} />;
}

/** A swarm run's tab: the run id, with its program's name. */
function SwarmRunTab({ runId, active, onSelect, onClose }: { runId: string; active: boolean; onSelect: () => void; onClose: () => void }) {
  const running = useSwarm((s) => s.runs?.find((r) => r.id === runId)?.status === "running");
  return <Tab title={runId} icon={running ? "loader-2" : "orbit"} active={active} onSelect={onSelect} onClose={onClose} />;
}

/** Channel sessions share their agent's name with its specialist runs, so their tabs say which kind they are. */
const CHANNEL_SESSION: Partial<Record<SessionKind, string>> = { listen: "triage", conversation: "thread" };

/** A crew run's session: a specialist's tab carries its avatar). Named once its session or run is loaded. */
function RunTab({ sessionId, active, onSelect, onClose }: { sessionId: string; active: boolean; onSelect: () => void; onClose: () => void }) {
  const session = useCrew((s) => s.sessions[sessionId]);
  const run = useCrew((s) => findRunBySession(s.byParent, sessionId));
  const peek = useCrew((s) => s.peekSession);
  const { nameOf } = usePeople();
  useEffect(() => {
    void peek(sessionId).catch(() => {});
  }, [sessionId, peek]);
  const agentId = session?.record.agentId ?? run?.agentId;
  const name = agentId ? nameOf("agent", agentId) : "Crew run";
  const suffix = run?.kind === "task" ? run.taskId : session ? CHANNEL_SESSION[session.record.kind] : undefined;
  const running = session?.running ?? (run ? runIsActive(run) : false);
  return (
    <Tab
      title={suffix ? `${name}: ${suffix}` : name}
      active={active}
      dot={statusDot(running, Boolean(session?.messages.length || run))}
      avatar={agentId ? <ActorAvatar kind="agent" id={agentId} name={name} size={18} className="shrink-0" /> : undefined}
      onSelect={onSelect}
      onClose={onClose}
    />
  );
}

/** A crew agent's profile, under its avatar and name. */
function AgentTab({ agentId, active, onSelect, onClose }: { agentId: string; active: boolean; onSelect: () => void; onClose: () => void }) {
  const { nameOf } = usePeople();
  const name = nameOf("agent", agentId);
  return <Tab title={name} active={active} avatar={<ActorAvatar kind="agent" id={agentId} name={name} size={18} className="shrink-0" />} onSelect={onSelect} onClose={onClose} />;
}

function TabBar({ sidebarHidden, onShowSidebar }: { sidebarHidden: boolean; onShowSidebar: () => void }) {
  const view = useApp((s) => s.view);
  const wsId = useApp((s) => s.activeWorkspaceId);
  const tabIds = useApp((s) => (s.activeWorkspaceId ? s.tabs[s.activeWorkspaceId] : undefined)) ?? [];
  const chats = useApp((s) => s.chats);
  const summaries = useApp((s) => (s.activeWorkspaceId ? s.chatList[s.activeWorkspaceId] : undefined)) ?? [];
  const channels = useChannels((s) => (wsId ? s.channels[wsId] : undefined));
  const openTab = useApp((s) => s.openTab);
  const closeTab = useApp((s) => s.closeTab);
  const setView = useApp((s) => s.setView);
  const newChat = useApp((s) => s.newChat);

  return (
    <div className="window-drag k-bar flex shrink-0 items-end border-b border-border bg-sidebar">
      {sidebarHidden && (
        <div className="window-no-drag flex shrink-0 items-center self-center pl-2 pr-1.5">
          <Tooltip content={`Expand sidebar (${modKey("B")})`}>
            <IconButton aria-label="Expand sidebar" onClick={onShowSidebar}>
              <Icon name="arrow-right-to-line" className="size-4" />
            </IconButton>
          </Tooltip>
        </div>
      )}
      <div className="window-no-drag scrollbar-hide flex min-w-0 flex-1 items-end gap-0.5 overflow-x-auto px-2">
        <Tab title="Programs" icon="target" active={view.kind === "home"} onSelect={() => setView({ kind: "home" })} />
        {tabIds.map((key) => {
          const tv = tabView(key);
          const active = viewTabKey(view) === key;
          if (tv.kind === "program") return <ProgramTab key={key} programId={tv.programId} active={active} onSelect={() => openTab(key)} onClose={() => closeTab(key)} />;
          if (tv.kind === "swarm-run") return <SwarmRunTab key={key} runId={tv.runId} active={active} onSelect={() => openTab(key)} onClose={() => closeTab(key)} />;
          if (tv.kind in SURFACE_TAB) {
            const t = SURFACE_TAB[tv.kind as Surface];
            return <Tab key={key} title={t.title} icon={t.icon} active={active} onSelect={() => openTab(key)} onClose={() => closeTab(key)} />;
          }
          if (tv.kind === "channel") {
            const name = channels?.find((c) => c.id === tv.channelId)?.name ?? "channel";
            return <Tab key={key} title={`#${name}`} icon="hash" active={active} onSelect={() => openTab(key)} onClose={() => closeTab(key)} />;
          }
          if (tv.kind === "run") return <RunTab key={key} sessionId={tv.sessionId} active={active} onSelect={() => openTab(key)} onClose={() => closeTab(key)} />;
          if (tv.kind === "doc") return <DocTab key={key} path={tv.path} active={active} onSelect={() => openTab(key)} onClose={() => closeTab(key)} render={Tab} />;
          if (tv.kind === "agent") return <AgentTab key={key} agentId={tv.agentId} active={active} onSelect={() => openTab(key)} onClose={() => closeTab(key)} />;
          const c = chats[key];
          const sum = summaries.find((s) => s.id === key);
          const title = c?.title ?? sum?.title ?? "New chat";
          return (
            <Tab
              key={key}
              title={title}
              active={active}
              dot={statusDot(c?.running ?? sum?.running, (c?.messages.length ?? sum?.messageCount ?? 0) > 0)}
              onSelect={() => openTab(key)}
              onClose={() => closeTab(key)}
            />
          );
        })}
        {!wsId && view.kind === "program" && <Tab title={view.programId} icon="target" active onSelect={() => {}} onClose={() => setView({ kind: "home" })} />}
        {!wsId && view.kind === "swarm-run" && <Tab title={view.runId} icon="orbit" active onSelect={() => {}} onClose={() => setView({ kind: "home" })} />}
        {!wsId && view.kind in SURFACE_TAB && <Tab title={SURFACE_TAB[view.kind as Surface].title} icon={SURFACE_TAB[view.kind as Surface].icon} active onSelect={() => {}} onClose={() => setView({ kind: "home" })} />}
        {view.kind === "issues" && <Tab title="Issues" icon="circle-dot" active onSelect={() => {}} onClose={() => setView({ kind: "home" })} />}
        {view.kind === "settings" && <Tab title="Settings" icon="settings" active onSelect={() => {}} onClose={() => setView({ kind: "home" })} />}
      </div>
      <div className="window-no-drag flex shrink-0 items-center gap-1 self-center px-1 @min-[40rem]:gap-2 @min-[40rem]:px-2">
        {wsId && (
          <Tooltip content={`New chat (${modKey("N")})`}>
            <IconButton aria-label="New chat" onClick={() => void newChat()}>
              <Icon name="plus" className="size-4" />
            </IconButton>
          </Tooltip>
        )}
      </div>
    </div>
  );
}

class Boundary extends Component<{ children: ReactNode; resetKey: string }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div role="alert" className="flex max-w-lg animate-rise-in items-start gap-2 rounded-plate border border-fault/25 bg-fault/[0.06] px-3 py-2 text-note text-fault-ink">
          <Icon name="circle-alert" size={15} weight="fill" className="mt-0.5 shrink-0" />
          <span>Something broke while drawing this view: {this.state.error.message}</span>
        </div>
      </div>
    );
  }
}

function Body() {
  const view = useApp((s) => s.view);
  if (view.kind === "program") return <ProgramPage key={view.programId} programId={view.programId} />;
  if (view.kind === "swarm-run") return <SwarmRunPage key={view.runId} runId={view.runId} />;
  if (view.kind === "runs") return <RunsPage />;
  if (view.kind === "gates") return <GatesPage />;
  if (view.kind === "notebooks") return <NotebooksPage />;
  if (view.kind === "feed") return <FeedPage />;
  if (view.kind === "budget") return <BudgetPage />;
  if (view.kind === "chat") return <ChatPage key={view.chatId} chatId={view.chatId} />;
  if (view.kind === "channel") return <ChannelPage key={view.channelId} channelId={view.channelId} />;
  if (view.kind === "run") return <RunPage key={view.sessionId} sessionId={view.sessionId} />;
  if (view.kind === "doc")
    return (
      <Suspense fallback={null}>
        <DocPage key={view.path} path={view.path} />
      </Suspense>
    );
  if (view.kind === "agent") return <AgentPage key={view.agentId} agentId={view.agentId} />;
  if (view.kind === "issues") return <IssuesPage />;
  if (view.kind === "settings")
    return (
      <Suspense fallback={null}>
        <SettingsPage section={view.section} />
      </Suspense>
    );
  return <ProgramsPage />;
}

function BodyWithBoundary() {
  const view = useApp((s) => s.view);
  const key = viewTabKey(view) ?? view.kind;
  return (
    <Boundary resetKey={key}>
      <Body />
    </Boundary>
  );
}

export function WorkspaceShell() {
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_HIDDEN_KEY) === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_HIDDEN_KEY, hidden ? "1" : "0");
    } catch {
      // ignore
    }
  }, [hidden]);
  useEffect(() => {
    const onToggle = () => setHidden((h) => !h);
    window.addEventListener("kestrel:toggle-sidebar", onToggle);
    return () => window.removeEventListener("kestrel:toggle-sidebar", onToggle);
  }, []);

  return (
    <div className="relative isolate flex h-dvh flex-col overflow-hidden bg-sidebar">
      <div className="relative flex flex-1 overflow-hidden">
        {!hidden && <Sidebar onHide={() => setHidden(true)} />}
        <div className="relative min-w-0 flex-1">
          <main data-work-area className="kestrel-pane relative flex h-full flex-col overflow-hidden bg-surface-1">
            <TabBar sidebarHidden={hidden} onShowSidebar={() => setHidden(false)} />
            <div className="relative min-h-0 flex-1">
              <BodyWithBoundary />
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}
