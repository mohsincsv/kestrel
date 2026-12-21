import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage, CrewRun } from "../../../shared/types.js";
import { api } from "../../lib/api.js";
import { cn } from "../../lib/utils.js";
import type { RunSession } from "../../store/crew.js";
import { Icon } from "../ui/icon.js";

// The run tab's composer. A running specialist or task takes a steer, as the lead's
// `agents` `message` gives it; a specialist that keeps a session for its chat takes a follow-up after it finished, as a
// new run in that session. Every other run tab stays read-only and says why. Sends show as queued rows
// until the message appears in the transcript.

/** What the owner can do from a run tab. It mirrors the bridge's rule in server/bridge/run-messages.ts. */
export type RunComposerMode = { kind: "loading" } | { kind: "steer" } | { kind: "follow-up" } | { kind: "read-only"; why: string };

export function runComposerMode(session: RunSession, run: CrewRun | undefined, names: { agent: string; lead: string }): RunComposerMode {
  const { agent } = names;
  if (session.record.kind === "listen" || session.record.kind === "conversation") {
    return { kind: "read-only", why: `This is ${agent}'s side of a channel thread. Answer in the thread, and ${agent} reads it there.` };
  }
  return run ? runMessageMode(run, names) : { kind: "loading" };
}

/** What a message to a crew run becomes, from its record alone (the composer's Crew control uses it too). */
export function runMessageMode(run: CrewRun, names: { agent: string; lead: string }): Exclude<RunComposerMode, { kind: "loading" }> {
  const { agent, lead } = names;
  if (run.status === "running") return { kind: "steer" };
  if (run.status === "queued") return { kind: "read-only", why: `${agent} hasn't started yet. You can message it once it's working.` };
  if (run.kind === "task") return { kind: "read-only", why: `This task has ended. Kestrel can't resume a finished task yet, so ask ${lead} to start a new one.` };
  if (run.sessionMode !== "persistent") return { kind: "read-only", why: `This was a one-off job, and ${agent}'s session ended with it. Ask ${lead} to dispatch ${agent} again.` };
  return { kind: "follow-up" };
}

type SendState = "sending" | "queued" | "delivered" | "error";
type SendKind = "steer" | "run";

interface Send {
  id: number;
  kind: SendKind;
  preview: string;
  state: SendState;
  /** What the session received, once the bridge answered; it is how the transcript's row is recognized. */
  text?: string;
  /** How many user rows already held that text, so an identical earlier message doesn't count as delivery. */
  seen?: number;
  error?: string;
}

const LOOK: Record<SendKind, Record<SendState, { label: string; dot: string; text: string }>> = {
  steer: {
    sending: { label: "Steering", dot: "bg-frontier animate-pulse", text: "text-frontier-ink" },
    queued: { label: "Steering", dot: "bg-frontier animate-pulse", text: "text-frontier-ink" },
    delivered: { label: "Steered", dot: "bg-verifier/80", text: "text-foreground/50" },
    error: { label: "Steer failed", dot: "bg-fault", text: "text-fault-ink/70" },
  },
  run: {
    sending: { label: "Queueing", dot: "bg-foreground/50 animate-pulse", text: "text-foreground/50" },
    queued: { label: "Queued", dot: "bg-foreground/40", text: "text-foreground/50" },
    delivered: { label: "Delivered", dot: "bg-verifier/80", text: "text-foreground/50" },
    error: { label: "Follow-up failed", dot: "bg-fault", text: "text-fault-ink/70" },
  },
};

/** A delivered row stays this long, then leaves. */
const DELIVERED_MS = 4000;

const userRows = (messages: ChatMessage[], text: string) => messages.filter((m) => m.role === "user" && m.text === text).length;

export function RunComposer({ sessionId, mode, agentName, messages }: { sessionId: string; mode: "steer" | "follow-up"; agentName: string; messages: ChatMessage[] }) {
  const [draft, setDraft] = useState("");
  const [sends, setSends] = useState<Send[]>([]);
  const nextId = useRef(1);
  const box = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    el.style.overflowY = el.scrollHeight > 160 ? "auto" : "hidden";
  }, [draft]);

  useEffect(() => {
    setSends((list) => {
      let changed = false;
      const next = list.map((s) => {
        if (s.state !== "queued" || s.text === undefined || userRows(messages, s.text) <= (s.seen ?? 0)) return s;
        changed = true;
        return { ...s, state: "delivered" as const };
      });
      return changed ? next : list;
    });
  }, [messages, sends]);

  useEffect(() => {
    if (!sends.some((s) => s.state === "delivered")) return;
    const t = window.setTimeout(() => setSends((list) => list.filter((s) => s.state !== "delivered")), DELIVERED_MS);
    return () => window.clearTimeout(t);
  }, [sends]);

  const patch = (id: number, p: Partial<Send>) => setSends((list) => list.map((s) => (s.id === id ? { ...s, ...p } : s)));

  async function submit() {
    const text = draft.trim();
    if (!text) return;
    const id = nextId.current++;
    const kind: SendKind = mode === "steer" ? "steer" : "run";
    setDraft("");
    setSends((list) => [...list.filter((s) => s.state !== "error").slice(-2), { id, kind, preview: text.replace(/\s+/g, " "), state: "sending" }]);
    try {
      const receipt = await api.messageRun(sessionId, { text });
      patch(id, { kind: receipt.sent === "run" ? "run" : "steer", state: "queued", text: receipt.text, seen: userRows(messages, receipt.text) });
    } catch (err) {
      patch(id, { state: "error", error: err instanceof Error ? err.message : String(err) });
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  }

  const steer = mode === "steer";
  return (
    <div className="k-hairline flex flex-col rounded-overlay p-1" data-run-composer={mode}>
      <div className="k-plate relative flex flex-col rounded-overlay focus-within:border-border-strong focus-within:ring-4 focus-within:ring-ring/10">
        <textarea
          ref={box}
          rows={1}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          aria-label={steer ? `Steer ${agentName}` : `Follow up with ${agentName}`}
          placeholder={steer ? `Steer ${agentName}…` : `Brief ${agentName} again…`}
          className="relative block w-full resize-none bg-transparent px-4 py-3 text-lead leading-[22px] text-foreground outline-none placeholder:text-foreground/40"
        />
        <div className="flex min-h-11 items-center gap-2 border-t border-(--hairline-faint) px-3">
          <span className="flex min-w-0 flex-1 flex-col py-1">
            {sends.length ? (
              sends.map((s) => {
                const look = LOOK[s.kind][s.state];
                return (
                  <span key={s.id} data-run-send={s.state} title={s.error ?? s.preview} className="flex h-6 w-full min-w-0 items-center gap-2">
                    <span className={cn("size-1.5 shrink-0 rounded-full", look.dot)} />
                    <span className={cn("shrink-0 text-note font-medium", look.text)}>{look.label}</span>
                    <span className={cn("min-w-0 flex-1 truncate text-note", s.error ? "text-fault-ink/60" : "text-muted-foreground")}>{s.error ?? s.preview}</span>
                  </span>
                );
              })
            ) : (
              <span className="truncate text-note text-foreground/40">
                {steer ? `Joins ${agentName}'s work after its current step.` : `Starts a new run in ${agentName}'s session, and the lead hears how it went.`}
              </span>
            )}
          </span>
          <span title={steer ? "Steer (⏎)" : "Send (⏎)"}>
            <button
              type="button"
              aria-label={steer ? "Steer" : "Send follow-up"}
              disabled={!draft.trim()}
              onClick={() => void submit()}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-full k-plate-accent transition-[transform,opacity,filter] duration-150 ease-out-soft hover:scale-105 active:scale-95 disabled:pointer-events-none disabled:opacity-35 [&_svg]:size-4"
            >
              <Icon name="arrow-up" weight="bold" />
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}

/** The footer of a run tab that can't take a message: the reason, in a sentence. */
export function RunReadOnly({ why }: { why: string }) {
  return (
    <p data-run-readonly className="flex items-start gap-2.5 rounded-plate border border-(--hairline) bg-foreground/[0.03] px-3.5 py-2.5 text-note leading-5 text-muted-foreground">
      <Icon name="lock" className="mt-0.5 size-3.5 shrink-0 text-foreground/40" />
      {why}
    </p>
  );
}
