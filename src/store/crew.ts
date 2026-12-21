import { useEffect, useState } from "react";
import { create } from "zustand";
import type { ChatMessage, CrewRun, RunProjection, StreamEvent } from "../../shared/types.js";
import { api } from "../lib/api.js";
import { applyStreamEvent } from "../lib/stream.js";

// The crew as the chat UI sees it: the runs each chat started, polled from
// GET /api/runs?parentId= while any of them is live, and the transcripts of run sessions open in a tab, fed by
// GET /api/runs/:sessionId and its stream.

/** How often a chat with live crew work re-reads its runs. The elapsed timers tick locally between polls. */
const POLL_MS = 1000;

export type RunSession = RunProjection & { running: boolean };

export const runIsActive = (r: CrewRun) => r.status === "queued" || r.status === "running";

interface CrewState {
  /** Crew runs per parent session (the chat that started them), oldest first. */
  byParent: Record<string, CrewRun[]>;
  /** Run sessions open in a tab, by session id. */
  sessions: Record<string, RunSession>;
  refreshRuns(parentId: string): Promise<void>;
  /** Loads a run session and follows its stream; returns the unsubscribe. */
  watchSession(sessionId: string): () => void;
  /** Loads a run session once without following it, so a restored tab can name itself. */
  peekSession(sessionId: string): Promise<void>;
}

const peeking = new Set<string>();

/** Keeps unchanged records as the same objects, so rows that read them only re-render when their run changed. */
function merge(prev: CrewRun[] | undefined, next: CrewRun[]): CrewRun[] | null {
  const old = new Map((prev ?? []).map((r) => [r.id, r]));
  let changed = next.length !== (prev?.length ?? 0);
  const out = next.map((r) => {
    const p = old.get(r.id);
    if (p && JSON.stringify(p) === JSON.stringify(r)) return p;
    changed = true;
    return r;
  });
  return changed ? out : null;
}

type Folded = RunSession | "refetch";

/** One stream event folded into a run session's rows, or "refetch" when the event names rows this copy lacks. */
function foldRunEvent(s: RunSession, ev: StreamEvent): Folded {
  if (ev.type === "run_start") {
    if (s.messages.some((m) => m.id === ev.messageId)) return { ...s, running: true };
    if (!ev.userMessage) return "refetch";
    const reply: ChatMessage = { id: ev.messageId, role: "assistant", text: "", thinking: "", tools: [], createdAt: new Date().toISOString(), agentId: s.record.agentId };
    return { ...s, running: true, messages: [...s.messages, ev.userMessage, reply] };
  }
  const messageEvents = new Set<StreamEvent["type"]>(["snapshot", "text_delta", "thinking_delta", "tool_start", "tool_input_delta", "tool_use_complete", "tool_progress", "tool_result", "run_end"]);
  if (!messageEvents.has(ev.type)) return s;
  const at = ev.type === "snapshot" ? s.messages.findIndex((m) => m.id === ev.message.id) : s.messages.map((m) => m.role).lastIndexOf("assistant");
  if (at < 0) return "refetch";
  const messages = [...s.messages];
  messages[at] = applyStreamEvent(messages[at], ev);
  return { ...s, messages, running: ev.type !== "run_end" };
}

export const useCrew = create<CrewState>((set, get) => ({
  byParent: {},
  sessions: {},

  async refreshRuns(parentId) {
    const { runs } = await api.listRuns(parentId);
    const merged = merge(get().byParent[parentId], runs);
    if (merged) set({ byParent: { ...get().byParent, [parentId]: merged } });
  },

  watchSession(sessionId) {
    let closed = false;
    let unsubscribe: (() => void) | null = null;
    const load = async () => {
      const { run } = await api.getRun(sessionId);
      if (!closed) set({ sessions: { ...get().sessions, [sessionId]: run } });
      if (run.record.parentId) void get().refreshRuns(run.record.parentId).catch(() => {});
    };
    const onEvent = (ev: StreamEvent) => {
      const s = get().sessions[sessionId];
      if (!s) return;
      const next = foldRunEvent(s, ev);
      if (next === "refetch" || ev.type === "run_end") void load().catch(() => {});
      if (next !== "refetch") set({ sessions: { ...get().sessions, [sessionId]: next } });
    };
    void load()
      .then(() => {
        if (!closed) unsubscribe = api.subscribeRun(sessionId, onEvent);
      })
      .catch(() => {});
    return () => {
      closed = true;
      unsubscribe?.();
    };
  },

  async peekSession(sessionId) {
    if (get().sessions[sessionId] || peeking.has(sessionId)) return;
    peeking.add(sessionId);
    try {
      const { run } = await api.getRun(sessionId);
      if (!get().sessions[sessionId]) set({ sessions: { ...get().sessions, [sessionId]: run } });
      if (run.record.parentId) await get().refreshRuns(run.record.parentId);
    } finally {
      peeking.delete(sessionId);
    }
  },
}));

/** Any polled run by id, whichever chat started it. */
export function findRun(byParent: Record<string, CrewRun[]>, id: string | undefined): CrewRun | undefined {
  if (!id) return undefined;
  for (const runs of Object.values(byParent)) {
    const hit = runs.find((r) => r.id === id);
    if (hit) return hit;
  }
  return undefined;
}

/** The newest run a session did (a persistent specialist's session takes many). */
export function findRunBySession(byParent: Record<string, CrewRun[]>, sessionId: string): CrewRun | undefined {
  let found: CrewRun | undefined;
  for (const runs of Object.values(byParent)) for (const r of runs) if (r.sessionId === sessionId && (!found || r.createdAt >= found.createdAt)) found = r;
  return found;
}

/**
 * Keeps a chat's runs current: one read when the chat opens or `nudge` changes (a crew tool call finished,
 * a turn started or ended), then a read every POLL_MS while the chat runs or any of its runs is queued or running.
 */
export function useCrewPolling(parentId: string, busy: boolean, nudge: string): void {
  const refresh = useCrew((s) => s.refreshRuns);
  const live = useCrew((s) => (s.byParent[parentId] ?? []).some(runIsActive));
  useEffect(() => {
    if (parentId) void refresh(parentId).catch(() => {});
  }, [parentId, nudge, busy, refresh]);
  useEffect(() => {
    if (!parentId || (!live && !busy)) return;
    const t = window.setInterval(() => {
      if (!document.hidden) void refresh(parentId).catch(() => {});
    }, POLL_MS);
    return () => window.clearInterval(t);
  }, [parentId, live, busy, refresh]);
}

/** Re-renders every second while `active`, for elapsed timers. */
export function useSecondTick(active: boolean): number {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => setN((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [active, setN]);
  return Date.now();
}
