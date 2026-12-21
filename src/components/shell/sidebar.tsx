import { motion } from "motion/react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ChatSummary } from "../../../shared/types.js";
import { setThemeMode, useThemeMode } from "../../lib/theme.js";
import { cn, relativeTime } from "../../lib/utils.js";
import { type Surface, useActiveWorkspace, useApp } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { AgentRows } from "../agents/sidebar-section.js";
import { ChannelRows, NewChannelButton } from "../channels/sidebar-section.js";
import { usePoll } from "../channels/people.js";
import { DocRows, NewDocButton } from "../docs/sidebar-section.js";
import { Icon } from "../ui/icon.js";
import {
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
  modKey,
  NAV_SPRING,
  ThemeToggle,
  Tooltip,
} from "../ui/primitives.js";
import { KestrelLogo, WorkspaceAvatar } from "./brand.js";

// Workspace sidebar .

/** A size token from the stylesheet, so the sidebar's default width is set in one place. */
function cssPx(name: string, fallback: number): number {
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name));
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

const W_KEY = "kestrel_workspace_sidebar_width";
const W_MIN = 200;
const W_MAX = 520;

function readWidth(): number {
  try {
    const v = Number(localStorage.getItem(W_KEY));
    if (Number.isFinite(v) && v > 0) return Math.min(W_MAX, Math.max(W_MIN, v));
  } catch {
    // ignore
  }
  return cssPx("--sidebar-w", 236);
}

function NavRow({ icon, label, active, onClick, tooltip, badge }: { icon: string; label: string; active?: boolean; onClick: () => void; tooltip?: string; badge?: ReactNode }) {
  const btn = (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "group relative flex k-row w-full min-w-0 cursor-pointer items-center gap-2 rounded-keycap px-2.5 text-left text-body outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/40",
        active ? "font-medium text-foreground" : "k-hover-row",
      )}
    >
      {active && <motion.span layoutId="nav-pill" className="k-plate-soft absolute inset-0 rounded-keycap" transition={NAV_SPRING} />}
      <span
        className={cn(
          "relative flex flex-none transition-transform duration-200 group-hover:scale-110 [&_svg]:size-4",
          active ? "text-foreground" : "text-muted-foreground group-hover:text-foreground/80",
        )}
      >
        <Icon name={icon} />
      </span>
      <span className="relative min-w-0 flex-1 truncate">{label}</span>
      {badge}
    </button>
  );
  return tooltip ? (
    <Tooltip content={tooltip} side="right">
      {btn}
    </Tooltip>
  ) : (
    btn
  );
}

/** The workbench's six surfaces, in the order the sidebar lists them. Programs is the home view. */
const SURFACE_ROWS: Array<{ kind: "home" | Surface; icon: string; label: string }> = [
  { kind: "home", icon: "target", label: "Programs" },
  { kind: "runs", icon: "orbit", label: "Swarm runs" },
  { kind: "gates", icon: "shield-check", label: "Gates" },
  { kind: "notebooks", icon: "book-open", label: "Notebooks" },
  { kind: "feed", icon: "messages-square", label: "Feed" },
  { kind: "budget", icon: "coins", label: "Models and budget" },
];

const COLLAPSED_KEY = "kestrel_sidebar_collapsed_sections";
function useCollapsedSections(): [Set<string>, (id: string) => void] {
  const [set, setSet] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]") as string[]);
    } catch {
      return new Set();
    }
  });
  const toggle = useCallback((id: string) => {
    setSet((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);
  return [set, toggle];
}

function Section({ id, label, actions, collapsed, onToggle, children }: { id: string; label: string; actions?: ReactNode; collapsed: boolean; onToggle: (id: string) => void; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-0.5">
      <div className="group/section relative mx-2 flex items-center px-2.5 pb-1 pt-4">
        <button type="button" onClick={() => onToggle(id)} className="flex min-w-0 flex-1 items-center gap-1 text-left outline-none">
          <span className="k-kicker truncate transition-colors duration-150 group-hover/section:text-foreground/70">{label}</span>
          <Icon
            name="chevron-down"
            className={cn(
              "h-3 w-3 shrink-0 text-foreground/40 transition-[opacity,transform,color] duration-200",
              collapsed ? "-rotate-90 opacity-100" : "opacity-0 group-hover/section:opacity-100",
            )}
          />
        </button>
        {actions && <div className="-my-1 -mr-[5px] flex items-center gap-0.5">{actions}</div>}
      </div>
      {!collapsed && children}
    </section>
  );
}

function ChatRow({ chat, active }: { chat: ChatSummary; active: boolean }) {
  const openChat = useApp((s) => s.openChat);
  const del = useApp((s) => s.deleteChat);
  const rename = useApp((s) => s.renameChat);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(chat.title);
  const title = chat.title.trim() && chat.title.toLowerCase() !== "new chat" ? chat.title : "New chat";

  return (
    <div className="group/row relative flex animate-fade-in items-center">
      {active ? (
        <motion.span layoutId="nav-pill" className="k-plate-soft pointer-events-none absolute inset-x-2 inset-y-0 rounded-keycap" transition={NAV_SPRING} />
      ) : (
        <span className="pointer-events-none absolute inset-x-2 inset-y-0 rounded-keycap transition-colors duration-150 group-hover/row:bg-foreground/[0.04]" />
      )}
      {editing ? (
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            setEditing(false);
            if (draft.trim() && draft !== chat.title) void rename(chat.id, draft.trim());
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") {
              setDraft(chat.title);
              setEditing(false);
            }
          }}
          className="relative mx-2 k-row min-w-0 flex-1 rounded-keycap bg-transparent px-2.5 font-sans text-body text-foreground outline-none"
        />
      ) : (
        <button
          type="button"
          onClick={() => void openChat(chat.id)}
          onDoubleClick={() => {
            setDraft(chat.title);
            setEditing(true);
          }}
          title={chat.preview || title}
          className="relative flex k-row min-w-0 flex-1 cursor-pointer items-center gap-2 pl-4.5 pr-4.5 text-left outline-none"
        >
          <span className={cn("min-w-0 flex-1 truncate font-sans text-body", active ? "font-medium text-foreground" : "text-foreground/80")}>{title}</span>
          {chat.running ? (
            <span className="ml-auto size-1.5 shrink-0 animate-pulse rounded-full bg-frontier group-hover/row:opacity-0" aria-label="Running" />
          ) : (
            <span className="ml-auto shrink-0 text-micro k-num text-foreground/40 group-hover/row:opacity-0">{relativeTime(chat.updatedAt)}</span>
          )}
        </button>
      )}
      {!editing && (
        <Menu>
          <MenuTrigger asChild>
            <button
              type="button"
              aria-label="Chat actions"
              className="absolute right-3 flex k-row w-6 shrink-0 items-center justify-center text-muted-foreground opacity-0 outline-none transition-opacity duration-150 hover:text-foreground focus-visible:opacity-100 group-hover/row:opacity-100 data-[state=open]:opacity-100"
            >
              <Icon name="ellipsis" className="size-4" />
            </button>
          </MenuTrigger>
          <MenuContent align="start" side="right" className="w-44">
            <MenuItem
              onSelect={() => {
                setDraft(chat.title);
                setEditing(true);
              }}
            >
              <Icon name="pencil" />
              Rename
            </MenuItem>
            <MenuItem onSelect={() => void del(chat.id)} className="text-fault-ink hover:text-fault-ink focus:text-fault-ink">
              <Icon name="trash-2" />
              Delete
            </MenuItem>
          </MenuContent>
        </Menu>
      )}
    </div>
  );
}

function WorkspaceChip() {
  const ws = useActiveWorkspace();
  const workspaces = useApp((s) => s.workspaces);
  const select = useApp((s) => s.selectWorkspace);
  const setView = useApp((s) => s.setView);
  const openPicker = useApp((s) => s.setFolderPickerOpen);
  const theme = useThemeMode();
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className="group relative flex k-row w-fit min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-keycap px-2 outline-none transition-colors duration-150 hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {ws ? <WorkspaceAvatar name={ws.name} size={24} /> : <span className="size-6 rounded-chip border border-dashed border-border-strong" />}
          <span className="min-w-0 truncate text-body font-medium text-foreground">{ws?.name ?? "Open a folder"}</span>
          <Icon name="chevron-down" className="size-[13px] shrink-0 text-muted-foreground" />
        </button>
      </MenuTrigger>
      <MenuContent align="start" className="w-64">
        <MenuItem onSelect={() => setView({ kind: "home" })}>
          <Icon name="target" />
          Programs
        </MenuItem>
        <MenuItem onSelect={() => openPicker(true)}>
          <Icon name="folder-open" />
          Open folder…
        </MenuItem>
        {workspaces.length > 0 && (
          <>
            <MenuSeparator />
            <MenuLabel>Recent</MenuLabel>
            {workspaces.slice(0, 8).map((w) => (
              <MenuItem key={w.id} onSelect={() => void select(w.id)}>
                <WorkspaceAvatar name={w.name} size={16} className="rounded-chip" />
                <span className="min-w-0 flex-1 truncate">{w.name}</span>
                {w.id === ws?.id && <Icon name="check" className="size-3.5 shrink-0 text-foreground/60" />}
              </MenuItem>
            ))}
          </>
        )}
        <MenuSeparator />
        <div className="flex min-k-row items-center gap-2 pl-2.5 pr-1 font-sans text-body text-foreground/80">
          <Icon name="sun-moon" className="size-4 shrink-0 text-muted-foreground" />
          Theme
          <span className="ml-auto">
            <ThemeToggle value={theme} onChange={setThemeMode} />
          </span>
        </div>
        <MenuItem onSelect={() => setView({ kind: "settings" })}>
          <Icon name="settings" />
          Settings
          <span className="ml-auto pl-3 text-micro k-num text-muted-foreground">{modKey(",")}</span>
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

export function Sidebar({ onHide }: { onHide: () => void }) {
  const [width, setWidth] = useState(readWidth);
  const [dragging, setDragging] = useState(false);
  const ws = useActiveWorkspace();
  const view = useApp((s) => s.view);
  const chats = useApp((s) => (s.activeWorkspaceId ? s.chatList[s.activeWorkspaceId] : undefined)) ?? [];
  const newChat = useApp((s) => s.newChat);
  const setView = useApp((s) => s.setView);
  const openView = useApp((s) => s.openView);
  const running = useSwarm((s) => s.runs?.filter((r) => r.status === "running").length ?? 0);
  const refreshRuns = useSwarm((s) => s.refreshRuns);
  usePoll(refreshRuns, 4000);
  const setPalette = useApp((s) => s.setPaletteOpen);
  const auth = useApp((s) => s.auth);
  const [collapsed, toggle] = useCollapsedSections();
  const [showAll, setShowAll] = useState(false);
  const startX = useRef(0);
  const startW = useRef(0);

  useEffect(() => {
    try {
      localStorage.setItem(W_KEY, String(Math.round(width)));
    } catch {
      // ignore
    }
  }, [width]);

  const onDown = (e: React.MouseEvent) => {
    e.preventDefault();
    startX.current = e.clientX;
    startW.current = width;
    setDragging(true);
    const move = (ev: MouseEvent) => {
      const max = Math.min(W_MAX, Math.max(W_MIN, window.innerWidth * 0.45));
      setWidth(Math.min(max, Math.max(W_MIN, startW.current + ev.clientX - startX.current)));
    };
    const up = () => {
      setDragging(false);
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  };

  const visible = showAll ? chats : chats.slice(0, 12);
  const activeChatId = view.kind === "chat" ? view.chatId : null;

  return (
    <aside
     
      className={cn("relative flex h-full shrink-0 flex-col border-r border-border bg-sidebar text-sidebar-foreground", !dragging && "transition-[width] duration-150 ease-out-soft")}
      style={{ width }}
    >
      <div className="window-drag titlebar-row titlebar-pad-start flex shrink-0 items-center justify-between border-b border-border pr-3">
        <button
          type="button"
          onClick={() => setView({ kind: "home" })}
          className="window-no-drag flex h-7 min-w-0 items-center gap-1.5 rounded-keycap text-black outline-none focus-visible:ring-2 focus-visible:ring-ring/40 dark:text-white"
        >
          <KestrelLogo />
        </button>
        <Tooltip content={`Collapse sidebar (${modKey("B")})`} side="right">
          <IconButton aria-label="Collapse sidebar" onClick={onHide}>
            <Icon name="arrow-left-to-line" className="size-4" />
          </IconButton>
        </Tooltip>
      </div>
      <div className="flex min-h-0 flex-1 flex-col pb-3">
        <header className="shrink-0 space-y-3 px-3 pt-1">
          <div className="flex min-w-0 items-center justify-between gap-1">
            <WorkspaceChip />
            <Tooltip content={`Search (${modKey("K")})`}>
              <IconButton aria-label="Search chats and folders" onClick={() => setPalette(true)}>
                <Icon name="search" className="size-4" />
              </IconButton>
            </Tooltip>
          </div>
        </header>
        <nav aria-label="Workspace" className="scrollbar-hide mt-4 flex min-h-0 flex-1 flex-col overflow-y-auto pb-2">
          <div className="shrink-0 px-3">
            <div className="flex flex-col gap-0.5">
              {SURFACE_ROWS.map((row) => (
                <NavRow
                  key={row.label}
                  icon={row.icon}
                  label={row.label}
                  active={row.kind === "home" ? view.kind === "home" || view.kind === "program" : row.kind === "runs" ? view.kind === "runs" || view.kind === "swarm-run" : view.kind === row.kind}
                  onClick={() => (row.kind === "home" ? setView({ kind: "home" }) : openView({ kind: row.kind }))}
                  badge={row.kind === "runs" && running > 0 ? <span className="relative k-epoch k-num" aria-label={`${running} running`}>{running}</span> : undefined}
                />
              ))}
            </div>
          </div>
          {ws && (
            <Section id="notebooks" label="Recent notebooks" collapsed={collapsed.has("notebooks")} onToggle={toggle} actions={<NewDocButton workspaceId={ws.id} />}>
              <DocRows workspaceId={ws.id} />
            </Section>
          )}
          {ws && (
            <div className="mt-1 flex shrink-0 flex-col gap-0.5 px-3 pt-1">
              <span className="k-kicker px-2.5 pb-1 pt-3">Feed</span>
              <NavRow icon="circle-dot" label="Issues" active={view.kind === "issues"} onClick={() => setView({ kind: "issues" })} />
            </div>
          )}
          {ws && (
            <Section id="channels" label="Channels" collapsed={collapsed.has("channels")} onToggle={toggle} actions={<NewChannelButton workspaceId={ws.id} />}>
              <ChannelRows workspaceId={ws.id} />
            </Section>
          )}
          {ws && (
            <Section id="agents" label="Crew" collapsed={collapsed.has("agents")} onToggle={toggle}>
              <AgentRows />
            </Section>
          )}
          {ws && (
            <Section
              id="chats"
              label="Chats"
              collapsed={collapsed.has("chats")}
              onToggle={toggle}
              actions={
                <Tooltip content="New chat">
                  <button
                    type="button"
                    aria-label="New chat"
                    onClick={() => void newChat()}
                    className="group/add flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
                  >
                    <Icon name="plus" className="size-[13px] transition-transform duration-200 group-hover/add:rotate-90" />
                  </button>
                </Tooltip>
              }
            >
              {chats.length === 0 ? (
                <p className="mx-2 px-2.5 py-1.5 text-body text-muted-foreground">No chats in this folder.</p>
              ) : (
                <>
                  {visible.map((c) => (
                    <ChatRow key={c.id} chat={c} active={c.id === activeChatId} />
                  ))}
                  {chats.length > visible.length && (
                    <button type="button" onClick={() => setShowAll(true)} className="mx-2 flex k-row items-center px-2.5 text-left text-body text-muted-foreground hover:text-foreground">
                      Show {chats.length - visible.length} more
                    </button>
                  )}
                </>
              )}
            </Section>
          )}
        </nav>
        <div className="px-3">
          <div className="flex shrink-0 flex-col gap-0.5 border-t border-(--hairline) pt-1.5">
            <NavRow icon="settings" label="Settings" active={view.kind === "settings"} onClick={() => setView({ kind: "settings" })} tooltip={`Settings (${modKey(",")})`} />
          </div>
          <div className="mt-1.5 flex shrink-0 items-center gap-1.5 px-1 pt-1">
            <Tooltip content={auth?.loggedIn ? `${auth.email ?? "Signed in"} · ${auth.cliVersion ?? ""}` : "Claude not connected"} side="top">
              <button
                type="button"
                onClick={() => setView({ kind: "settings", section: "claude" })}
                className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-(--hairline) bg-foreground/[0.04] px-2 text-micro font-medium k-num text-foreground/85"
              >
                <span className={cn("size-1.5 rounded-full", auth?.loggedIn ? "bg-verifier" : auth ? "bg-frontier" : "bg-foreground/30")} />
                {auth?.cliVersion ? `Claude ${auth.cliVersion.split(" ")[0]}` : "Claude"}
              </button>
            </Tooltip>
            {ws?.gitBranch && (
              <span className="flex min-w-0 items-center gap-1 text-micro text-foreground/40">
                <Icon name="git-branch" className="size-3 shrink-0" />
                <span className="truncate font-mono">{ws.gitBranch}</span>
              </span>
            )}
            <span className="ml-auto" />
          </div>
        </div>
      </div>
      <div
        role="separator"
        aria-label="Resize sidebar"
        tabIndex={0}
        onMouseDown={onDown}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") setWidth((w) => Math.max(W_MIN, w - 16));
          if (e.key === "ArrowRight") setWidth((w) => Math.min(W_MAX, w + 16));
        }}
        className="group/resize absolute inset-y-0 right-[-3px] z-30 flex w-1.5 cursor-col-resize items-center justify-center outline-none"
      >
        <span className={cn("k-plate-chip flex h-7 w-3.5 items-center justify-center rounded-full opacity-0 transition-opacity group-hover/resize:opacity-100 group-focus-visible/resize:opacity-100", dragging && "opacity-100")}>
          <Icon name="grip-vertical" className="size-3 text-muted-foreground" />
        </span>
      </div>
    </aside>
  );
}
