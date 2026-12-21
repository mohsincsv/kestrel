import { Popover } from "radix-ui";
import { type KeyboardEvent, useMemo, useState } from "react";
import type { ChatSession, CrewRun, SpecialistRun, ToolCallBlock } from "../../../shared/types.js";
import { api } from "../../lib/api.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import type { CrewMember } from "../../store/channels.js";
import { useCrew } from "../../store/crew.js";
import { usePeople } from "../channels/people.js";
import { Badge, Dot } from "../ui/button.js";
import { AgentFace, type FaceState } from "../ui/agent-face.js";
import { Icon } from "../ui/icon.js";
import { isClaudeAgentCall } from "./crew-activity.js";
import { runMessageMode } from "./run-composer.js";

// Crew control: the crew working in this chat, at the left of the
// tray's footer row. A pi chat's units come from its specialist runs; a Claude Code chat's from its subagent calls,
// which have no Kestrel session, so only pi runs open a tab or take a message.

export type UnitState = "working" | "fault" | "paused" | "ready" | "idle";

export interface CrewUnit {
  id: string;
  name: string;
  role: string;
  lead: boolean;
  state: UnitState;
  detail: string;
  /** The unit's newest specialist run in this chat (pi chats). */
  run?: SpecialistRun;
}

const LOOK: Record<UnitState, { word: string; face: FaceState; dot: string; tone: "active" | "failed" | "pending" | "neutral"; order: number }> = {
  working: { word: "Working", face: "working", dot: "text-verifier-ink/80", tone: "active", order: 0 },
  fault: { word: "Failed", face: "fault", dot: "text-fault-ink/75", tone: "failed", order: 1 },
  paused: { word: "Stopped", face: "ready", dot: "text-frontier-ink/65", tone: "pending", order: 2 },
  ready: { word: "Ready", face: "ready", dot: "text-foreground/60", tone: "neutral", order: 3 },
  idle: { word: "Idle", face: "idle", dot: "text-foreground/30", tone: "neutral", order: 4 },
};

const RUN_STATE: Record<CrewRun["status"], UnitState> = { queued: "working", running: "working", failed: "fault", stopped: "paused", completed: "ready", skipped: "ready" };
const CALL_STATE: Record<ToolCallBlock["status"], UnitState> = { running: "working", error: "fault", done: "ready" };

const firstLine = (text: string) => text.split("\n").find((l) => l.trim())?.trim() ?? "";

interface Work {
  agentId: string;
  state: UnitState;
  detail: string;
  at: string;
  run?: SpecialistRun;
}

/** Each agent's newest piece of work in the chat: specialist runs for pi, Task and Agent calls for Claude Code. */
function workOf(chat: ChatSession, runs: CrewRun[]): Work[] {
  if (chat.engine === "pi") {
    return runs
      .filter((r): r is SpecialistRun => r.kind === "specialist")
      .map((r) => ({ agentId: r.agentId, state: RUN_STATE[r.status], detail: firstLine(r.brief), at: r.createdAt, run: r }));
  }
  return chat.messages.flatMap((m) =>
    (m.tools ?? []).filter(isClaudeAgentCall).map((t) => ({
      agentId: String(t.input?.subagent_type ?? "general-purpose"),
      state: CALL_STATE[t.status],
      detail: firstLine(String(t.input?.description ?? t.input?.prompt ?? "")),
      at: t.startedAt ?? m.createdAt,
    })),
  );
}

export function crewUnits(roster: CrewMember[], chat: ChatSession, runs: CrewRun[], leadName: string): CrewUnit[] {
  const newest = new Map<string, Work>();
  for (const w of workOf(chat, runs)) {
    const had = newest.get(w.agentId);
    if (!had || w.state === "working" || (had.state !== "working" && w.at >= had.at)) newest.set(w.agentId, w);
  }
  const leadMember = roster.find((m) => m.role === "Lead");
  const lead: CrewUnit = {
    id: leadMember?.id ?? chat.agentId,
    name: leadMember?.name ?? leadName,
    role: "Lead",
    lead: true,
    state: chat.running ? "working" : "ready",
    detail: chat.running ? "Steering the crew" : "Standing by",
  };
  const members = roster.filter((m) => m !== leadMember);
  for (const id of newest.keys()) if (!members.some((m) => m.id === id)) members.push({ id, name: id, role: "Found in this chat" });
  return [
    lead,
    ...members.map((m): CrewUnit => {
      const w = newest.get(m.id);
      return { id: m.id, name: m.name, role: m.role, lead: false, state: w?.state ?? "idle", detail: w?.detail || "Idle, ready for a brief", run: w?.run };
    }),
  ];
}

function MessageBox({ unit, onDone }: { unit: CrewUnit & { run: SpecialistRun }; onDone: () => void }) {
  const [text, setText] = useState("");
  const [state, setState] = useState<{ kind: "idle" | "sending" | "error" | "sent"; note?: string }>({ kind: "idle" });
  const submit = async () => {
    const value = text.trim();
    if (!value || state.kind === "sending") return;
    setState({ kind: "sending" });
    try {
      const receipt = await api.messageRun(unit.run.sessionId, { text: value });
      setState({ kind: "sent", note: receipt.sent === "run" ? `${unit.name} started a follow-up run` : `Steered ${unit.name}` });
      setText("");
      window.setTimeout(onDone, 1600);
    } catch (err) {
      setState({ kind: "error", note: err instanceof Error ? err.message : String(err) });
    }
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
    if (e.key === "Escape") onDone();
  };
  return (
    <div className="mx-2.5 mb-1.5 flex flex-col gap-1" data-crew-message={unit.id}>
      <div className="flex h-9 items-center gap-2 rounded-keycap border border-border bg-surface-1 py-1 pl-2.5 pr-1 shadow-recess focus-within:border-border-strong">
        <input
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
          disabled={state.kind === "sending"}
          aria-label={`Message ${unit.name}`}
          placeholder={unit.run.status === "running" ? `Steer ${unit.name}…` : `Brief ${unit.name} again…`}
          className="min-w-0 flex-1 bg-transparent text-body text-foreground outline-none placeholder:text-foreground/40"
        />
        <button type="button" aria-label="Send" disabled={!text.trim() || state.kind === "sending"} onClick={() => void submit()} className="k-plate-accent flex size-7 shrink-0 items-center justify-center rounded-full disabled:opacity-35 [&_svg]:size-3.5">
          <Icon name="arrow-up" weight="bold" />
        </button>
      </div>
      {state.note && <span className={cn("px-1 text-micro", state.kind === "error" ? "text-fault-ink" : "text-muted-foreground")}>{state.note}</span>}
    </div>
  );
}

export function CrewControl({ chat, leadName }: { chat: ChatSession; leadName: string }) {
  const runs = useCrew((s) => s.byParent[chat.id]);
  const openRun = useApp((s) => s.openRun);
  const { crew } = usePeople();
  const [open, setOpen] = useState(false);
  const [writing, setWriting] = useState<string | null>(null);
  const units = useMemo(() => crewUnits(crew, chat, runs ?? [], leadName), [crew, chat, runs, leadName]);
  const busy = units.filter((u) => u.state !== "idle").sort((a, b) => LOOK[a.state].order - LOOK[b.state].order);
  const count = (s: UnitState) => units.filter((u) => u.state === s).length;
  const [working, faults, paused] = [count("working"), count("fault"), count("paused")];
  const pill = faults > 0 ? `${faults} ${faults === 1 ? "fault" : "faults"}` : working > 0 ? `${working} active` : paused > 0 ? `${paused} paused` : `${units.length} units`;
  const tone = faults > 0 ? "failed" : working > 0 ? "active" : "pending";

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setWriting(null);
      }}
    >
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label="Crew control"
          className="group/crew relative flex h-8 min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-keycap px-2 text-left outline-none transition-colors duration-150 ease-out-soft hover:bg-foreground/[0.04] focus-visible:bg-foreground/[0.04]"
        >
          <Icon name="users" size={15} className="shrink-0 text-muted-foreground transition-colors group-hover/crew:text-foreground" />
          <span className="min-w-0 truncate text-body font-medium text-foreground/80 transition-colors group-hover/crew:text-foreground">Crew control</span>
          {busy.length > 0 && (
            <span className="hidden items-center pl-1 @[30rem]/strip:flex" data-crew-stack>
              {busy.slice(0, 4).map((u, i) => (
                <span key={u.id} className={cn("relative flex shrink-0", i > 0 && "-ml-1.5")}>
                  <AgentFace id={u.id} name={u.name} size={20} state={LOOK[u.state].face} />
                </span>
              ))}
              {busy.length > 4 && <span className="ml-1 text-micro font-medium k-num text-foreground/40">+{busy.length - 4}</span>}
            </span>
          )}
          <span data-crew-pill className="k-pill k-tone-idle k-num">
            {(faults > 0 || working > 0 || paused > 0) && <Dot tone={tone} live={tone === "active"} />}
            {pill}
          </span>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          data-crew-control
          className="k-overlay z-40 flex max-h-80 w-[480px] max-w-[calc(100vw-2rem)] animate-rise-in flex-col overflow-hidden rounded-overlay outline-none"
        >
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            <div className="sticky -top-1.5 z-10 -mx-1.5 -mt-1.5 mb-1 flex items-center gap-2 border-b border-border/60 bg-popover px-4 py-2.5">
              <Icon name="users" size={15} className="shrink-0 text-muted-foreground" />
              <span className="text-body font-semibold text-foreground">Crew control</span>
              <span className="text-micro k-num text-foreground/40">{units.length} units</span>
              <span className="ml-auto flex items-center gap-2.5 text-micro font-medium k-num">
                {working > 0 && <span className="text-verifier-ink">{working} working</span>}
                {faults > 0 && <span className="text-fault-ink">{faults} failed</span>}
                {paused > 0 && <span className="text-frontier-ink">{paused} stopped</span>}
                {count("ready") > 0 && <span className="text-foreground/70">{count("ready")} ready</span>}
                {count("idle") > 0 && <span className="text-foreground/40">{count("idle")} idle</span>}
              </span>
            </div>
            {units.map((u) => {
              const look = LOOK[u.state];
              const run = u.run;
              const mode = run ? runMessageMode(run, { agent: u.name, lead: leadName }) : null;
              const canWrite = mode?.kind === "steer" || mode?.kind === "follow-up";
              const title = run
                ? `${u.name}: click to read its transcript`
                : chat.engine === "claude-code" && !u.lead && u.state !== "idle"
                  ? `Claude Code runs ${u.name} inside its own process, so there is no transcript tab`
                  : undefined;
              return (
                <div key={u.id}>
                  <div
                    data-crew-unit={u.id}
                    data-state={u.state}
                    title={title}
                    onClick={
                      run
                        ? () => {
                            setOpen(false);
                            openRun(run.sessionId);
                          }
                        : undefined
                    }
                    className={cn(
                      "grid h-10 grid-cols-[minmax(8rem,0.8fr)_minmax(0,1.8fr)_auto] items-center gap-3 rounded-keycap px-2.5 transition-colors duration-150 ease-out-soft hover:bg-background",
                      run && "cursor-pointer",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <AgentFace id={u.id} name={u.name} size={20} state={look.face} />
                      <Icon name="circle" weight="fill" size={6} className={cn("shrink-0", look.dot)} />
                      <span className="truncate text-body text-foreground/80">{u.name}</span>
                    </span>
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="k-pill k-tone-idle">{u.role}</span>
                      <span className="min-w-0 truncate text-note text-muted-foreground" title={u.detail}>
                        {u.detail}
                      </span>
                    </span>
                    <span className="flex items-center gap-1">
                      {canWrite && run && (
                        <button
                          type="button"
                          aria-label={`Message ${u.name}`}
                          title={mode?.kind === "steer" ? `Steer ${u.name}` : `Brief ${u.name} again`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setWriting(writing === u.id ? null : u.id);
                          }}
                          className="inline-flex size-7 items-center justify-center rounded-full text-foreground/40 transition-colors duration-150 ease-out-soft hover:bg-foreground/[0.05] hover:text-foreground"
                        >
                          <Icon name="message-circle" size={15} />
                        </button>
                      )}
                      <Badge tone={look.tone}>
                        {u.state === "working" && <Dot tone="active" live />}
                        {look.word}
                      </Badge>
                    </span>
                  </div>
                  {writing === u.id && run && <MessageBox unit={{ ...u, run }} onDone={() => setWriting(null)} />}
                </div>
              );
            })}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
