import { getAgentPersona } from "../../shared/agents.js";
import type { StreamEvent } from "../../shared/types.js";
import { SWARM_MONITOR_KEEP_MS, SWARM_THREAD_ORDER, type SwarmThreadState, type SwarmThread, type SwarmThreadKind, type SwarmMonitorView, toolActivity } from "../../shared/swarm-monitor.js";
import { onAnyChatEvent } from "../chat-events.js";
import { leadName, readRoster } from "../engine/crew.js";
import { getChat } from "../store.js";
import type { PiManagerPool } from "./pool.js";

// The swarm monitor's board: every chat and channel conversation that is working, waiting on
// the owner or recently settled, kept in memory from the bridge's event bus. GET /api/swarm/monitor reads it; nothing is
// written to disk, so a bridge restart starts it empty, as it does every run.

/** Who a session is, for the sessions the panel lists. Null for the kinds it leaves out (specialists, tasks, listen). */
export interface ThreadIdentity {
  kind: SwarmThreadKind;
  workspaceId: string;
  agentId: string;
  agentName: string;
  title: string | null;
}

interface Entry extends ThreadIdentity {
  sessionId: string;
  state: SwarmThreadState;
  activity: string | null;
  since: number;
}

type Change = Partial<Pick<Entry, "state" | "activity" | "title">>;

/** One event's effect on a thread, or null when it changes nothing the panel shows. */
function reduce(entry: Entry | undefined, ev: StreamEvent): Change | null {
  switch (ev.type) {
    case "run_start":
      return { state: "working", activity: ev.userMessage?.meta?.kind === "trigger" ? "Woken by trigger" : "Thinking" };
    case "tool_start":
      return entry?.state === "working" && !ev.parentToolUseId ? { activity: toolActivity(ev.name) } : null;
    case "text_delta":
      return entry?.state === "working" && entry.activity !== "Writing a reply" ? { activity: "Writing a reply" } : null;
    case "question":
      if (ev.question) return { state: "waiting", activity: null };
      return entry?.state === "waiting" ? { state: "working", activity: "Thinking" } : null;
    case "run_end":
      return { state: ev.aborted ? "stopped" : ev.error ? "failed" : "done", activity: null };
    case "session_info_changed":
      return ev.title && entry ? { title: ev.title } : null;
    default:
      return null;
  }
}

export class SwarmMonitorBoard {
  private readonly entries = new Map<string, Entry>();
  /** Session ids already looked up and left out, so their events cost one map lookup. */
  private readonly ignored = new Set<string>();
  /** Titles set before a session's first event (a channel conversation's channel). */
  private readonly labels = new Map<string, string>();
  private stop: (() => void) | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  /** Starts following the event bus; `identify` names a session the first time it emits, or leaves it out. */
  watch(identify: (sessionId: string) => ThreadIdentity | null): void {
    this.stop?.();
    this.stop = onAnyChatEvent((id, ev) => this.observe(id, ev, identify));
  }

  label(sessionId: string, title: string): void {
    this.labels.set(sessionId, title);
    const entry = this.entries.get(sessionId);
    if (entry) entry.title = title;
  }

  forget(sessionId: string): void {
    this.entries.delete(sessionId);
    this.labels.delete(sessionId);
  }

  observe(sessionId: string, ev: StreamEvent, identify: (sessionId: string) => ThreadIdentity | null): void {
    if (this.ignored.has(sessionId)) return;
    const entry = this.entries.get(sessionId);
    const change = reduce(entry, ev);
    if (!change) return;
    if (!entry) {
      if (ev.type !== "run_start" && ev.type !== "question") return;
      const who = identify(sessionId);
      if (!who) {
        if (this.ignored.size > 5000) this.ignored.clear();
        return void this.ignored.add(sessionId);
      }
      const title = this.labels.get(sessionId) ?? who.title;
      this.entries.set(sessionId, { ...who, title, sessionId, state: change.state ?? "working", activity: change.activity ?? null, since: this.now() });
      return;
    }
    if (change.state && change.state !== entry.state) entry.since = this.now();
    Object.assign(entry, change);
  }

  view(workspaceName: (workspaceId: string) => string | null): SwarmMonitorView {
    const cutoff = this.now() - SWARM_MONITOR_KEEP_MS;
    const byWorkspace = new Map<string, SwarmThread[]>();
    for (const [id, e] of this.entries) {
      if (e.state !== "working" && e.state !== "waiting" && e.since < cutoff) {
        this.entries.delete(id);
        continue;
      }
      const thread: SwarmThread = { sessionId: e.sessionId, kind: e.kind, agentId: e.agentId, agentName: e.agentName, title: e.title, state: e.state, activity: e.activity, since: e.since };
      byWorkspace.set(e.workspaceId, [...(byWorkspace.get(e.workspaceId) ?? []), thread]);
    }
    const workspaces = [...byWorkspace].flatMap(([workspaceId, threads]) => {
      const name = workspaceName(workspaceId);
      if (name === null) return [];
      threads.sort((a, b) => SWARM_THREAD_ORDER[a.state] - SWARM_THREAD_ORDER[b.state] || b.since - a.since);
      return [{ workspaceId, name, threads }];
    });
    return { workspaces };
  }
}

export const swarmMonitor = new SwarmMonitorBoard();

/** A crew member's or chat persona's display name: the lead's configured name for the lead. */
function agentName(agentId: string): string {
  const roster = readRoster();
  if (agentId === "claude" || agentId === roster.lead.id) return leadName();
  return roster.specialists.find((s) => s.id === agentId)?.name ?? getAgentPersona(agentId).name;
}

/** Chats from their files, channel conversations from the live pool; every other kind stays off the panel. */
export function identifyThread(pool: PiManagerPool): (sessionId: string) => ThreadIdentity | null {
  return (sessionId) => {
    const chat = getChat(sessionId);
    if (chat) return { kind: "chat", workspaceId: chat.workspaceId, agentId: chat.agentId, agentName: agentName(chat.agentId), title: chat.title };
    const record = pool.peek(sessionId)?.record;
    if (record?.kind !== "conversation") return null;
    return { kind: "conversation", workspaceId: record.workspaceId, agentId: record.agentId, agentName: agentName(record.agentId), title: null };
  };
}
