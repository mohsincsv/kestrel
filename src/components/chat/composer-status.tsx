import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage, Goal, PlanStep } from "../../../shared/types.js";
import { cn } from "../../lib/utils.js";
import { Icon } from "../ui/icon.js";
import { Markdown } from "./markdown.js";

// The composer's status slot: the chat's goal and its current
// plan, docked at the top of the tray. Both rows open to their full text.

/** The chat's current plan: the newest `update_plan` call that went through. Both engines store it under that name. */
export function latestPlan(messages: ChatMessage[]): PlanStep[] | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const calls = messages[i].tools ?? [];
    for (let j = calls.length - 1; j >= 0; j--) {
      const call = calls[j];
      if (call.name !== "update_plan" || call.status !== "done" || call.isError) continue;
      const plan = call.input?.plan;
      if (!Array.isArray(plan)) continue;
      const steps = plan.filter(
        (s): s is PlanStep => typeof s?.step === "string" && (s.status === "pending" || s.status === "in_progress" || s.status === "completed"),
      );
      return steps.length ? steps : null;
    }
  }
  return null;
}

/**
 * How long the agent has worked on the goal: the part of each finished run after the goal was set, from the runs'
 * own durations, plus the run still going. The row shows the same "goal active time".
 */
export function goalActiveMs(goal: Goal, messages: ChatMessage[], live: { running: boolean; startedAt?: number; now: number }): number {
  const since = Date.parse(goal.createdAt);
  let ms = 0;
  for (const m of messages) {
    const took = m.usage?.durationMs;
    if (m.role !== "assistant" || !took) continue;
    const end = Date.parse(m.createdAt) + took;
    ms += Math.max(0, Math.min(took, end - since));
  }
  if (live.running && live.startedAt) ms += Math.max(0, live.now - Math.max(live.startedAt, since));
  return ms;
}

/** The objective's first line as plain words: Kestrel drops the `**Outcome:**` markup. */
export function goalLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line
    .replace(/^\s*(#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s*)/, "")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|\W)[*_](\S.*?\S|\S)[*_](?=\W|$)/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

const GOAL_STATUS: Record<Goal["status"], { label: string; dot: string }> = {
  active: { label: "Active", dot: "bg-verifier animate-pulse" },
  waiting: { label: "Waiting", dot: "bg-verifier" },
  paused: { label: "Paused", dot: "bg-frontier" },
  complete: { label: "Done", dot: "bg-foreground/35" },
  dropped: { label: "Dropped", dot: "bg-foreground/25" },
};

const ACTION = "inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-colors duration-150 ease-out-soft hover:bg-surface-hover focus-visible:outline-none active:scale-[0.97]";

function Chevron({ open, label, onToggle }: { open: boolean; label: string; onToggle: () => void }) {
  const text = `${open ? "Hide" : "Show"} ${label}`;
  return (
    <button
      type="button"
      title={text}
      aria-label={text}
      aria-expanded={open}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-foreground/40 transition-colors duration-150 ease-out-soft hover:bg-surface-hover hover:text-foreground focus-visible:text-foreground focus-visible:outline-none"
    >
      <Icon name="chevron-down" weight="bold" size={12} className={cn("transition-transform duration-200 ease-out-soft", open && "rotate-180")} />
    </button>
  );
}

function Action({ title, onClick, className, children }: { title: string; onClick: () => void; className: string; children: ReactNode }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn(ACTION, className)}
    >
      {children}
    </button>
  );
}

function clock(ms: number): { hours: string; rest: string } {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return { hours: pad(Math.floor(s / 3600)), rest: `${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` };
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [active]);
  return active ? now : Date.now();
}

export interface GoalControls {
  pause(): void;
  resume(): void;
  drop(): void;
  /** Stops the run now, for a goal already paused while its last turn still goes. */
  stop(): void;
}

function GoalRow({ goal, messages, running, startedAt, threaded, controls }: { goal: Goal; messages: ChatMessage[]; running: boolean; startedAt?: number; threaded: boolean; controls: GoalControls }) {
  const [open, setOpen] = useState(false);
  const ticking = goal.status === "active" && running;
  const now = useNow(ticking);
  const time = clock(goalActiveMs(goal, messages, { running: ticking, startedAt, now }));
  const st = GOAL_STATUS[goal.status];
  const reason = goal.status === "paused" || goal.status === "waiting" ? goal.pausedReason : undefined;
  return (
    <div className="relative" data-goal-row={goal.status}>
      {threaded && <span aria-hidden className="absolute -bottom-[10px] left-[11.5px] top-[26px] w-px bg-(--hairline)" />}
      <div className="flex h-8 min-w-0 cursor-pointer items-center gap-3" onClick={() => setOpen((o) => !o)}>
        <span className="flex size-6 shrink-0 items-center justify-center text-muted-foreground">
          <Icon name="flag" size={14} />
        </span>
        <span className="shrink-0 text-note font-medium text-foreground">Goal</span>
        <span className="flex shrink-0 items-center gap-1.5 text-micro text-muted-foreground" title={reason}>
          <span aria-hidden className={cn("size-1.5 rounded-full", st.dot)} />
          {st.label}
        </span>
        <span className="min-w-0 flex-1 truncate text-note text-foreground/70" title={open ? undefined : goal.objective}>
          {open ? null : goalLine(goal.objective)}
        </span>
        <span
          data-goal-time
          title={ticking ? "Time the agent has worked on this goal" : "Time the agent worked on this goal"}
          className={cn("flex h-[18px] shrink-0 items-center text-micro k-num", ticking ? "text-muted-foreground" : "text-foreground/40")}
        >
          <span className={cn(time.hours === "00" && "text-foreground/30")}>{time.hours}:</span>
          {time.rest}
        </span>
        <span className="flex shrink-0 items-center">
          {(goal.status === "active" || goal.status === "waiting") && (
            <Action title="Pause goal: the current turn finishes, then it stops" onClick={controls.pause} className="text-foreground/40 hover:text-frontier-ink focus-visible:text-frontier-ink">
              <Icon name="pause" weight="fill" size={13} />
            </Action>
          )}
          {goal.status === "paused" && running && (
            <Action title="Stop now" onClick={controls.stop} className="text-fault-ink/70 hover:text-fault-ink focus-visible:text-fault-ink">
              <Icon name="square" weight="fill" size={12} />
            </Action>
          )}
          {(goal.status === "paused" || goal.status === "waiting") && !running && (
            <Action title="Resume goal" onClick={controls.resume} className="text-verifier-ink">
              <Icon name="play" weight="fill" size={13} />
            </Action>
          )}
          {goal.status !== "complete" && (
            <Action title="Drop goal" onClick={controls.drop} className="text-foreground/40 hover:text-fault-ink focus-visible:text-fault-ink">
              <Icon name="x" weight="bold" size={12} />
            </Action>
          )}
          <Chevron open={open} label="goal" onToggle={() => setOpen((o) => !o)} />
        </span>
      </div>
      {open && (
        <div className="animate-fade-in pb-2 pl-9 pr-8 pt-1" data-goal-detail>
          {reason && <p className="mb-1.5 text-note leading-5 text-frontier-ink">{reason}</p>}
          <div className={cn("hide-scrollbar max-h-[30vh] overflow-y-auto overscroll-contain text-body leading-5 text-foreground/85", goal.objective.length > 600 && "pb-4")}>
            <Markdown text={goal.objective} />
          </div>
        </div>
      )}
    </div>
  );
}

function current(plan: PlanStep[]): number {
  const i = plan.findIndex((s) => s.status === "in_progress");
  return i >= 0 ? i : plan.findIndex((s) => s.status === "pending");
}

function StepMarker({ status, n }: { status: PlanStep["status"]; n: number }) {
  if (status === "completed") {
    return (
      <span className="flex size-4 items-center justify-center rounded-full bg-foreground/10 text-foreground/60">
        <Icon name="check" weight="bold" size={9} />
      </span>
    );
  }
  if (status === "in_progress") {
    return (
      <span className="flex size-4 items-center justify-center rounded-full border border-data/50 bg-data/10">
        <span className="size-1.5 animate-pulse rounded-full bg-data" />
      </span>
    );
  }
  return <span className="flex size-4 items-center justify-center rounded-full border border-border text-micro font-medium k-num text-muted-foreground">{n}</span>;
}

function PlanRow({ plan }: { plan: PlanStep[] }) {
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLOListElement>(null);
  const at = current(plan);
  useLayoutEffect(() => {
    const ol = list.current;
    const li = at >= 0 ? (ol?.children[at] as HTMLElement | undefined) : undefined;
    if (ol && li) ol.scrollTop = Math.max(0, li.offsetTop - ol.clientHeight / 2);
  }, [open, at]);
  const step = at >= 0 ? plan[at] : null;
  const done = plan.filter((s) => s.status === "completed").length;
  return (
    <div className="relative" data-plan-row>
      {open && <span aria-hidden className="absolute left-[11.5px] top-[26px] h-[6px] w-px bg-(--hairline)" />}
      <div className="flex h-8 min-w-0 cursor-pointer items-center gap-3" onClick={() => setOpen((o) => !o)}>
        <span className={cn("flex size-6 shrink-0 items-center justify-center", step?.status === "in_progress" ? "text-foreground/80" : "text-muted-foreground")}>
          <Icon name="list-todo" size={14} />
        </span>
        <span className="shrink-0 text-note font-medium text-foreground">Plan</span>
        <span className="flex min-w-0 flex-1 items-center gap-2 text-note">
          {open ? null : step ? (
            <>
              <span className="shrink-0 tabular-nums text-muted-foreground">Step {at + 1}</span>
              <span className="min-w-0 truncate text-foreground/70" title={step.step}>
                {step.step}
              </span>
            </>
          ) : (
            <span className="truncate text-muted-foreground">All steps done</span>
          )}
        </span>
        <span aria-hidden className="flex shrink-0 items-center gap-[2px]" data-plan-bar>
          {plan.map((s, i) => (
            <span
              key={i}
              data-step={s.status}
              className={cn(
                "h-2.5 w-[3px] rounded-full transition-colors duration-200 ease-out-soft",
                s.status === "completed" && "bg-foreground/45",
                s.status === "in_progress" && "animate-pulse bg-data",
                s.status === "pending" && "bg-foreground/15",
              )}
            />
          ))}
        </span>
        <span className="shrink-0 text-micro k-num text-muted-foreground" data-plan-count>
          {done}/{plan.length}
        </span>
        <Chevron open={open} label="plan" onToggle={() => setOpen((o) => !o)} />
      </div>
      {open && (
        <ol ref={list} className="hide-scrollbar relative max-h-[40vh] animate-fade-in overflow-y-auto overscroll-contain pb-1.5" data-plan-steps>
          {plan.map((s, i) => (
            <li key={`${i}:${s.step}`} className="relative flex min-w-0 gap-3 py-1">
              <span aria-hidden className={cn("absolute left-[11.5px] top-0 h-[7px] w-px", i > 0 && plan[i - 1].status === "completed" ? "bg-foreground/25" : "bg-(--hairline)")} />
              {i < plan.length - 1 && <span aria-hidden className={cn("absolute bottom-0 left-[11.5px] top-[23px] w-px", s.status === "completed" ? "bg-foreground/25" : "bg-(--hairline)")} />}
              <span className="flex w-6 shrink-0 justify-center pt-[2px]">
                <StepMarker status={s.status} n={i + 1} />
              </span>
              <span
                className={cn(
                  "min-w-0 flex-1 pr-8 text-note leading-5",
                  s.status === "completed" && "text-muted-foreground",
                  s.status === "in_progress" && "font-medium text-foreground",
                  s.status === "pending" && "text-foreground/75",
                )}
              >
                {s.step}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** Nothing when the chat has neither a goal nor a plan; a dropped goal no longer shows. */
export function ComposerStatus({ goal, plan, messages, running, startedAt, controls }: { goal: Goal | null; plan: PlanStep[] | null; messages: ChatMessage[]; running: boolean; startedAt?: number; controls: GoalControls }) {
  const shownGoal = goal && goal.status !== "dropped" ? goal : null;
  if (!shownGoal && !plan) return null;
  return (
    <div className="flex flex-col gap-1 rounded-t-overlay border-b border-(--hairline-faint) px-3 py-1.5" data-composer-status>
      {shownGoal && <GoalRow goal={shownGoal} messages={messages} running={running} startedAt={startedAt} threaded={Boolean(plan)} controls={controls} />}
      {plan && <PlanRow plan={plan} />}
    </div>
  );
}
