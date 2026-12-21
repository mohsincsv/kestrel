import { type ComponentProps, useMemo, useState } from "react";
import type { ChatMessage, CrewRun, CrewRunStatus, ToolCallBlock } from "../../../shared/types.js";
import { parseToolInput } from "../../lib/stream.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { findRun, runIsActive, useCrew, useSecondTick } from "../../store/crew.js";
import { ActorAvatar, usePeople } from "../channels/people.js";
import { Button, Dot } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { Markdown } from "./markdown.js";
import { Chevron, firstLine, PreBlock, ROW, SubRow } from "./tool-activity.js";

// The crew in the chat: one row per `agents` dispatch with a
// sub-row per job, one row per `tasks` call, the task banner and the waiting row. Live status comes from the
// chat's polled runs (store/crew.ts), and each run record names the tool call that started it.

type Tone = ComponentProps<typeof Dot>["tone"];

/** Kestrel adds Queued and Skipped to Working / Finished / Failed / Stopped. */
export const RUN_STATUS: Record<CrewRunStatus, { label: string; tone: Tone; live?: boolean }> = {
  queued: { label: "Queued", tone: "pending" },
  running: { label: "Working", tone: "active", live: true },
  completed: { label: "Finished", tone: "idle" },
  failed: { label: "Failed", tone: "failed" },
  stopped: { label: "Stopped", tone: "pending" },
  skipped: { label: "Skipped", tone: "idle" },
};

/** The task banner's words for the same statuses. */
const TASK_STATUS: Record<CrewRunStatus, string> = {
  queued: "Queued",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  stopped: "Stopped",
  skipped: "Skipped",
};

/** : 42s, 3m 07s, 1h 02m. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

function runElapsed(run: { startedAt?: string; endedAt?: string } | undefined, now: number): string | null {
  if (!run?.startedAt) return null;
  const end = run.endedAt ? Date.parse(run.endedAt) : now;
  return elapsed(end - Date.parse(run.startedAt));
}

// Which runs a tool call started: the records that carry its id. A wait's result adds each run's output when it is still
// whole JSON (the output store cuts results over 8 KB), and is the only link for records written before runs named their call.

interface Job {
  agent: string;
  task: string;
}

interface RunEntry {
  run: string;
  agent: string;
  status?: CrewRunStatus;
  output?: string;
  error?: string;
  /** A Claude Code subagent has no run record, so its times and nested steps come from its tool call. */
  startedAt?: string;
  endedAt?: string;
  steps?: ToolCallBlock[];
}

function parseJson(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function entries(x: unknown): RunEntry[] {
  if (!Array.isArray(x)) return [];
  return x.flatMap((e) => (e && typeof e === "object" && typeof (e as RunEntry).run === "string" ? [e as RunEntry] : []));
}

interface Dispatch {
  execution: "wait" | "background";
  jobs: Job[];
  /** One per job, in job order, once the runs exist. */
  runs: RunEntry[];
}

/** The polled runs a tool call started, in job order. */
function runsOfCall(byParent: Record<string, CrewRun[]>, callId: string): CrewRun[] {
  const found = Object.values(byParent).flatMap((runs) => runs.filter((r) => r.toolCallId === callId));
  const job = (r: CrewRun) => (r.kind === "specialist" ? (r.job ?? 0) : 0);
  return found.sort((a, b) => job(a) - job(b));
}

/** Claude Code's own subagent call (`Task`, `Agent` in newer releases), whose agent types are Kestrel's roster (`--agents`). */
export const isClaudeAgentCall = (call: ToolCallBlock) => /^(task|agent)$/i.test(call.name);

const CALL_STATUS: Record<ToolCallBlock["status"], CrewRunStatus> = { running: "running", done: "completed", error: "failed" };

/** A Claude Code subagent call as a one-job dispatch. Everything comes from the call itself: Claude Code runs the subagent in its own process. */
function claudeDispatch(call: ToolCallBlock, allTools: ToolCallBlock[]): Dispatch {
  const a = parseToolInput(call);
  const agent = String(a.subagent_type ?? "general-purpose");
  const entry: RunEntry = {
    run: call.id,
    agent,
    status: CALL_STATUS[call.status],
    output: call.status === "done" ? call.result : undefined,
    error: call.status === "error" ? call.result : undefined,
    startedAt: call.startedAt,
    endedAt: call.endedAt,
    steps: allTools.filter((t) => t.parentToolUseId === call.id),
  };
  return { execution: a.run_in_background ? "background" : "wait", jobs: [{ agent, task: String(a.description ?? a.prompt ?? "") }], runs: [entry] };
}

export function dispatchOf(call: ToolCallBlock, byParent: Record<string, CrewRun[]>, allTools: ToolCallBlock[] = []): Dispatch {
  if (isClaudeAgentCall(call)) return claudeDispatch(call, allTools);
  const a = parseToolInput(call);
  const jobs = Array.isArray(a.jobs) ? a.jobs.map((j: { agent?: unknown; task?: unknown }) => ({ agent: String(j?.agent ?? ""), task: String(j?.task ?? "") })) : [];
  const done = call.status === "error" ? null : parseJson(call.result);
  const inline = entries(done?.results);
  const linked = runsOfCall(byParent, call.id);
  const runs = linked.length
    ? linked.map((r) => ({ run: r.id, agent: r.agentId, status: r.status, output: inline.find((e) => e.run === r.id)?.output, error: r.error }))
    : entries(done?.results ?? done?.runs);
  return { execution: a.execution === "background" ? "background" : "wait", jobs, runs };
}

const isDispatch = (call: ToolCallBlock) => isClaudeAgentCall(call) || (call.name === "agents" && parseToolInput(call).action === "dispatch");

function usePolledRun(id: string | undefined): CrewRun | undefined {
  return useCrew((s) => findRun(s.byParent, id));
}

// Rows.

/** A row that holds its own buttons, so it is a div with the activity row's look instead of a button. */
const ROW_DIV =
  "group/activity -mx-2 flex h-8 w-[calc(100%+1rem)] min-w-0 items-center gap-2 rounded-keycap px-2 text-left text-body text-foreground/50 transition-colors duration-150 ease-out-soft hover:bg-foreground/[0.04] hover:text-foreground/80";

function StatusText({ run, entry, fallback, now }: { run: CrewRun | undefined; entry?: RunEntry; fallback: CrewRunStatus; now: number }) {
  const st = RUN_STATUS[run?.status ?? fallback];
  const time = runElapsed(run ?? entry, now);
  return (
    <span data-run-status={run?.status ?? fallback} className="flex items-center gap-1.5">
      <Dot tone={st.tone} live={st.live} />
      {st.label}
      {time && <span data-elapsed>· {time}</span>}
    </span>
  );
}

/** One job of a dispatch: who, what, how it stands, and Chat to open the specialist's session. */
function RunRow({ job, entry, callRunning, now }: { job: Job; entry: RunEntry | undefined; callRunning: boolean; now: number }) {
  const [open, setOpen] = useState(false);
  const run = usePolledRun(entry?.run);
  const openRun = useApp((s) => s.openRun);
  const { nameOf } = usePeople();
  const agent = run?.agentId ?? entry?.agent ?? job.agent;
  const name = nameOf("agent", agent);
  const status: CrewRunStatus = run?.status ?? entry?.status ?? (callRunning ? "queued" : "failed");
  const live = status === "running";
  const output = entry?.output ?? run?.preview ?? "";
  const error = run?.error ?? entry?.error;
  const steps = entry?.steps ?? [];
  const hasBody = Boolean(output || error || steps.length);
  return (
    <div className="w-full min-w-0" data-run-row={agent}>
      <div className={cn(ROW_DIV, "h-8 text-body text-foreground/45")}>
        <button type="button" disabled={!hasBody} aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none">
          <Icon name="corner-down-right" className="size-[14px] shrink-0" />
          <ActorAvatar kind="agent" id={agent} name={name} size={18} />
          <span className="max-w-36 shrink-0 truncate font-medium text-foreground/90">{name}</span>
          <span className={cn("min-w-0 max-w-[26rem] truncate", live && "shimmer-text")}>{firstLine(run?.brief ?? job.task, 200)}</span>
        </button>
        <span className="ml-auto flex shrink-0 items-center gap-3 text-note k-num">
          <StatusText run={run} entry={entry} fallback={status} now={now} />
          {run && (
            <Button variant="outline" className="h-6 rounded-keycap px-2.5 text-note" onClick={() => openRun(run.sessionId)}>
              Chat
            </Button>
          )}
        </span>
      </div>
      {open && hasBody && (
        <div className="animate-fade-in pb-2 pl-[23px] pt-0.5">
          {steps.length > 0 && (
            <div className="mb-1.5 ml-[7px] border-l border-border/60 pl-[15px]">
              {steps.map((t) => (
                <SubRow key={t.id} t={t} childTools={[]} />
              ))}
            </div>
          )}
          {error && <p className="pb-1.5 text-note leading-[18px] text-foreground/60">{error}</p>}
          {output && (
            <div data-run-output className="max-h-80 max-w-[720px] overflow-auto rounded-plate border border-border bg-surface-1 px-3 py-2.5 text-note leading-5 text-foreground/80">
              <Markdown text={output.slice(0, 20000)} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** A dispatch: "Asked N agents", their avatars and how many replied; open, one sub-row per job. */
function DispatchRow({ call, allTools }: { call: ToolCallBlock; allTools: ToolCallBlock[] }) {
  const [open, setOpen] = useState(false);
  const byParent = useCrew((s) => s.byParent);
  const d = dispatchOf(call, byParent, allTools);
  const { nameOf } = usePeople();
  const runs = d.runs.map((e) => findRun(byParent, e.run));
  const live = call.status === "running" || runs.some((r) => r && runIsActive(r));
  const now = useSecondTick(live && open);
  const failed = call.status === "error";
  const count = Math.max(d.jobs.length, d.runs.length);
  const agents = Array.from({ length: count }, (_, i) => runs[i]?.agentId ?? d.runs[i]?.agent ?? d.jobs[i]?.agent ?? "");
  const who = count === 1 ? nameOf("agent", agents[0]) : `${count} agents`;
  const verb = failed ? `Tried asking ${who}` : live ? `Asking ${who}` : `Asked ${who}`;
  const replied = runs.filter((r, i) => (r?.status ?? d.runs[i]?.status) === "completed").length;
  const repliedText = count > 1 && d.runs.length ? (replied === count ? "all replied" : `${replied} of ${count} replied`) : null;
  return (
    <div className="w-full min-w-0" data-dispatch={call.id}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={ROW}>
        <Icon name="users" className={cn("size-[15px] shrink-0", live && "animate-pulse text-foreground/70")} />
        <span className={cn("shrink-0", live && "shimmer-text")}>{verb}</span>
        <span className="flex shrink-0 items-center gap-0.5">
          {agents.slice(0, 6).map((a, i) => (
            <ActorAvatar key={`${a}-${i}`} kind="agent" id={a} name={nameOf("agent", a)} size={16} />
          ))}
        </span>
        {repliedText && <span className="hidden shrink-0 text-note text-foreground/35 @min-[30rem]:inline">{repliedText}</span>}
        <Chevron open={open} />
      </button>
      {open && (
        <div className="ml-[7px] animate-fade-in border-l border-border/60 pl-[15px]">
          {failed ? (
            <p className="py-1.5 text-note leading-[18px] text-foreground/60">{call.result}</p>
          ) : (
            Array.from({ length: count }, (_, i) => <RunRow key={i} job={d.jobs[i] ?? { agent: agents[i], task: "" }} entry={d.runs[i]} callRunning={call.status === "running"} now={now} />)
          )}
        </div>
      )}
    </div>
  );
}

const AGENT_ACTIONS: Record<string, (who: string) => [done: string, running: string]> = {
  roster: () => ["Checked the crew", "Checking the crew"],
  runs: () => ["Checked the crew's runs", "Checking the crew's runs"],
  status: (who) => [`Checked on ${who}`, `Checking on ${who}`],
  result: (who) => [`Read ${who}'s report`, `Reading ${who}'s report`],
  stop: (who) => [`Stopped ${who}`, `Stopping ${who}`],
  message: (who) => [`Messaged ${who}`, `Messaging ${who}`],
};

/** Every other agents action: one activity row, opening to the result (or to the message sent). */
function AgentActionRow({ call }: { call: ToolCallBlock }) {
  const [open, setOpen] = useState(false);
  const { nameOf } = usePeople();
  const a = parseToolInput(call);
  const action = String(a.action ?? "");
  const who = typeof a.agent === "string" ? nameOf("agent", a.agent) : typeof a.run_id === "string" ? a.run_id : "a specialist";
  const [done, running] = AGENT_ACTIONS[action]?.(who) ?? ["Used the crew", "Using the crew"];
  const verb = call.status === "error" ? `Tried ${running.charAt(0).toLowerCase()}${running.slice(1)}` : call.status === "running" ? running : done;
  const body = action === "message" && typeof a.message === "string" ? a.message : null;
  return (
    <div className="w-full min-w-0">
      <button type="button" aria-expanded={open} disabled={!call.result && !body} onClick={() => setOpen((v) => !v)} className={ROW}>
        <Icon name="users" className={cn("size-[15px] shrink-0", call.status === "running" && "animate-pulse text-foreground/70")} />
        <span className={cn("shrink-0", call.status === "running" && "shimmer-text")}>{verb}</span>
        {(call.result || body) && <Chevron open={open} />}
      </button>
      {open && (
        <div className="animate-fade-in pb-2 pl-[23px] pt-0.5">
          {body && (
            <div className="flex min-w-0 items-start gap-2 py-1.5 text-body leading-5">
              <span className="shrink-0 text-foreground/70">{who}</span>
              <span className="min-w-0 text-foreground/45">{body}</span>
            </div>
          )}
          {call.result && <PreBlock body={call.result.slice(0, 4000)} />}
        </div>
      )}
    </div>
  );
}

export function AgentsCall({ call, allTools = [] }: { call: ToolCallBlock; allTools?: ToolCallBlock[] }) {
  return isDispatch(call) ? <DispatchRow call={call} allTools={allTools} /> : <AgentActionRow call={call} />;
}

/** Records written before runs named their call are found through the receipt: `Started task "x" (task-1a2b3c4d) …`. */
function taskRunId(call: ToolCallBlock): string | undefined {
  return call.result?.match(/\((task-[0-9a-f]{8})\)/)?.[1];
}

const TASK_ACTIONS: Record<string, (task: string) => [done: string, running: string]> = {
  create_task: () => ["Started a task", "Starting a task"],
  list_tasks: () => ["Checked the tasks", "Checking the tasks"],
  task_status: (task) => [`Checked on ${task}`, `Checking on ${task}`],
  steer_task: (task) => [`Steered ${task}`, `Steering ${task}`],
  follow_up_task: (task) => [`Queued a follow-up for ${task}`, `Queueing a follow-up for ${task}`],
  stop_task: (task) => [`Stopped ${task}`, `Stopping ${task}`],
};

/** A `tasks` call: one line; a started task shows how it stands and opens from here. */
export function TaskCall({ call }: { call: ToolCallBlock }) {
  const a = parseToolInput(call);
  const action = String(a.action ?? "");
  const taskId = typeof a.task_id === "string" ? a.task_id : "a task";
  const run = useCrew((s) => (action === "create_task" ? (runsOfCall(s.byParent, call.id)[0] ?? findRun(s.byParent, taskRunId(call))) : undefined));
  const openRun = useApp((s) => s.openRun);
  const now = useSecondTick(Boolean(run && runIsActive(run)));
  const [done, running] = TASK_ACTIONS[action]?.(taskId) ?? ["Used the tasks", "Using the tasks"];
  const failed = call.status === "error";
  const verb = failed ? `Tried ${running.charAt(0).toLowerCase()}${running.slice(1)}` : call.status === "running" ? running : done;
  return (
    <div className="w-full min-w-0" data-task-call={action}>
      <div className={ROW_DIV}>
        <Icon name="workflow" className={cn("size-[15px] shrink-0", call.status === "running" && "animate-pulse text-foreground/70")} />
        <span className={cn("shrink-0", call.status === "running" && "shimmer-text")}>{verb}</span>
        {action === "create_task" && <span className="min-w-0 truncate font-mono text-note text-foreground/40">{taskId}</span>}
        {run && (
          <span className="ml-auto flex shrink-0 items-center gap-3 text-note k-num">
            <StatusText run={run} fallback={run.status} now={now} />
            <Button variant="outline" className="h-6 rounded-keycap px-2.5 text-note" onClick={() => openRun(run.sessionId)}>
              Open
            </Button>
          </span>
        )}
      </div>
      {failed && call.result && <p className="pb-2 pl-[23px] text-note leading-[18px] text-foreground/60">{call.result}</p>}
    </div>
  );
}

/** The chat's task banner: the newest running task, else the newest task, with Open task. */
export function TaskBanner({ chatId }: { chatId: string }) {
  const runs = useCrew((s) => s.byParent[chatId]);
  const openRun = useApp((s) => s.openRun);
  const { nameOf } = usePeople();
  const tasks = useMemo(() => (runs ?? []).filter((r) => r.kind === "task"), [runs]);
  const active = tasks.filter(runIsActive);
  const task = active.at(-1) ?? tasks.at(-1);
  const now = useSecondTick(Boolean(task && runIsActive(task)));
  if (!task || task.kind !== "task") return null;
  const running = runIsActive(task);
  const others = active.filter((t) => t.id !== task.id).length;
  const time = runElapsed(task, now);
  return (
    <div data-task-banner className="shrink-0 border-b border-(--hairline) px-4 @min-[40rem]:px-6">
      <div className="group/row relative mx-auto my-1 flex h-9 w-full max-w-[820px] items-center gap-2.5 rounded-keycap px-2.5 transition-colors duration-150 ease-out-soft hover:bg-foreground/[0.04]">
        <Icon name="workflow" className={cn("size-[15px] shrink-0 text-foreground/50", running && "animate-pulse")} />
        <ActorAvatar kind="agent" id={task.agentId} name={nameOf("agent", task.agentId)} size={18} />
        <span className="min-w-0 max-w-[20rem] truncate font-sans text-body text-foreground/85" title={task.brief}>
          {task.taskId}
        </span>
        {others > 0 && <span className="shrink-0 text-note text-foreground/40">+{others} more running</span>}
        <span data-task-status={task.status} className={cn("ml-auto flex shrink-0 items-center gap-1.5 font-sans text-note text-muted-foreground", running && "shimmer-text")}>
          <Dot tone={RUN_STATUS[task.status].tone} live={running} />
          {TASK_STATUS[task.status]}
          {time && <span className="k-num">· {time}</span>}
        </span>
        <Button variant="soft" className="h-6 gap-1.5 rounded-keycap px-2 text-note" onClick={() => openRun(task.sessionId)}>
          <Icon name="external-link" />
          Open task
        </Button>
      </div>
    </div>
  );
}

function namesLine(names: string[]): string {
  if (names.length <= 2) return names.join(" and ");
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} others`;
}

/** While the lead waits on a dispatch: "Waiting on A, B and 2 others", from the runs still going. */
export function WaitingRow({ message }: { message: ChatMessage | undefined }) {
  const byParent = useCrew((s) => s.byParent);
  const { nameOf } = usePeople();
  const agents = (message?.tools ?? [])
    .filter((t) => t.status === "running" && isDispatch(t))
    .flatMap((t) => {
      const d = dispatchOf(t, byParent);
      if (!d.runs.length) return d.jobs.map((j) => j.agent);
      return d.runs.flatMap((e) => {
        const r = findRun(byParent, e.run);
        return !r || runIsActive(r) ? [e.agent] : [];
      });
    })
    .filter(Boolean);
  const unique = [...new Set(agents)];
  if (!unique.length) return null;
  return (
    <div data-waiting-row className={cn(ROW, "mx-0 w-full animate-fade-in px-0 hover:bg-transparent")}>
      <span className="flex shrink-0 items-center gap-0.5">
        {unique.slice(0, 3).map((a) => (
          <ActorAvatar key={a} kind="agent" id={a} name={nameOf("agent", a)} size={16} />
        ))}
      </span>
      <span className="min-w-0 truncate shimmer-text">Waiting on {namesLine(unique.map((a) => nameOf("agent", a)))}</span>
    </div>
  );
}
