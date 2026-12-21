import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { CrewRun, SessionRecord, SpecialistRun } from "../../../shared/types.js";
import { readRoster, type RosterEntry, rosterTier } from "../../engine/crew.js";
import { createRun, isActive, listRuns, messageRun, newRunId, readOutput, readRun, type Settled, startRun, stopRun, transition } from "../crew-runs.js";
import type { SessionHost } from "../host.js";
import { now, reply, stringEnum, updateLine } from "./util.js";

// The agents tool (the lead's specialists, each job a pool session of kind
// "specialist" whose run is a SpecialistRun record. Specialists get no agents tool, so delegation is one level deep.

/** Kestrel's own caps. */
export const CREW_CAPS = { runningAgents: 8, runningAgentsPerChat: 4, swarmBreadth: 4 } as const;
export const SPECIALIST_INVOCATION = "kestrel.specialist_invocation";
const BRIEF_OUTPUT_CHARS = 1200;

const ACTIONS = ["roster", "recruit", "dismiss", "create", "delete", "dispatch", "runs", "status", "stop", "park", "message", "resume", "result", "cost"] as const;
const TIERS = ["economy", "balanced", "frontier"] as const;
const DELIVERIES = ["none", "brief", "full"] as const;
type Delivery = (typeof DELIVERIES)[number];

const Job = Type.Object({
  agent: Type.String({ description: "The specialist's id from the roster." }),
  task: Type.String({ minLength: 1, description: "A brief that stands on its own: the specialist can't see this chat." }),
  model_tier: Type.Optional(stringEnum(TIERS, "Overrides the specialist's usual tier for this job.")),
  context: Type.Optional(
    Type.Object({
      outputs: Type.Optional(Type.Array(Type.String(), { description: 'Saved output ids (out_…) the specialist should open with python outputs["…"].' })),
      files: Type.Optional(Type.Array(Type.String(), { description: "Files the specialist should read first." })),
    }),
  ),
  paths: Type.Optional(Type.Array(Type.String(), { description: "Files or folders the job is expected to change." })),
});
type Job = Static<typeof Job>;

const Params = Type.Object({
  action: stringEnum(ACTIONS),
  jobs: Type.Optional(Type.Array(Job)),
  execution: Type.Optional(stringEnum(["wait", "background"] as const)),
  strategy: Type.Optional(stringEnum(["parallel", "chain"] as const)),
  delivery: Type.Optional(stringEnum(DELIVERIES)),
  run_id: Type.Optional(Type.String()),
  agent: Type.Optional(Type.String()),
  session_id: Type.Optional(Type.String()),
  message: Type.Optional(Type.String({ minLength: 1 })),
});
type Params = Static<typeof Params>;
type Result = ReturnType<typeof reply>;

const DESCRIPTION = [
  "Your specialists. `roster` lists them.",
  "`dispatch` hands out `jobs`, each `{ agent, task }`. The task must stand on its own, since a specialist can't see this chat.",
  '`execution: "wait"` (the default) returns every result; `"background"` returns at once and each result arrives later as an agent-update message.',
  '`strategy: "parallel"` (the default) runs the jobs at the same time; `"chain"` runs them in order and adds each job\'s output to the next job\'s task.',
  "`delivery` sets how much output comes back inline: `none`, `brief` (the default, first 1200 characters) or `full`.",
  "`runs` lists this chat's runs. `status`, `result` and `stop` take `run_id` or `agent`. `message` steers a running specialist (`run_id`, `agent` or `session_id`, plus `message`).",
  `At most ${CREW_CAPS.swarmBreadth} jobs per dispatch and ${CREW_CAPS.runningAgentsPerChat} specialists running per chat.`,
].join(" ");

const json = (value: unknown) => reply(JSON.stringify(value, null, 2));
const cut = (text: string, n: number) => (text.length > n ? `${text.slice(0, n)}…` : text);

function resultView(run: CrewRun, text: string, delivery: Delivery) {
  const output = delivery === "none" || !text ? undefined : delivery === "full" ? text : cut(text, BRIEF_OUTPUT_CHARS);
  return { run: run.id, agent: run.agentId, status: run.status, ...(output ? { output } : {}), ...(run.outputRef ? { output_ref: run.outputRef } : {}), ...(run.error ? { error: run.error } : {}) };
}

/** What the specialist is sent: the job's task, what it should look at, and in a chain the previous step's output. */
function jobBrief(job: Job, previous: Settled | undefined): string {
  const parts = [job.task.trim()];
  if (job.context?.files?.length) parts.push(`Read these files first: ${job.context.files.map((f) => `\`${f}\``).join(", ")}.`);
  if (job.context?.outputs?.length) parts.push(`Saved outputs for you, open them from Python: ${job.context.outputs.map((o) => `outputs["${o}"]`).join(", ")}.`);
  if (job.paths?.length) parts.push(`This job is expected to change: ${job.paths.map((p) => `\`${p}\``).join(", ")}.`);
  if (previous) parts.push(`Output from the previous step (${previous.run.agentId}):\n\n${previous.text || "(no output)"}`);
  return parts.join("\n\n");
}

export function crewTools(host: SessionHost): ExtensionFactory {
  const chatId = host.record.id;
  const effort = () => host.read()?.effort ?? "medium";
  const mine = () => listRuns((r) => r.kind === "specialist" && r.parentId === chatId) as SpecialistRun[];

  const sessionFor = (run: SpecialistRun): SessionRecord => ({
    id: run.sessionId,
    kind: "specialist",
    agentId: run.agentId,
    workspaceId: run.workspaceId,
    cwd: host.record.cwd,
    parentId: chatId,
    tier: run.modelTier,
    createdAt: run.createdAt,
  });

  const notifyLead = (run: CrewRun) => {
    const line = updateLine("agent-update", { agent: run.agentId, status: run.status, run: run.id, output_ref: run.outputRef, error: run.error?.slice(0, 220), output: run.preview });
    host.pool.notify(chatId, line).catch((err) => console.error(`[bridge] agent update for ${chatId} failed`, err));
  };

  /** The caller's runs a lookup names: by run id, by session id, or every run of an agent (oldest first). */
  function target(p: Params): SpecialistRun[] | string {
    const by = p.run_id
      ? ({ key: "id", value: p.run_id, missing: `No specialist run ${p.run_id} in this chat.` } as const)
      : p.session_id
        ? ({ key: "sessionId", value: p.session_id, missing: `No specialist session ${p.session_id} in this chat.` } as const)
        : p.agent
          ? ({ key: "agentId", value: p.agent, missing: `${p.agent} has no runs in this chat.` } as const)
          : null;
    if (!by) return "Name the run with run_id or agent.";
    const found = mine().filter((r) => r[by.key] === by.value);
    return found.length ? found : by.missing;
  }

  async function dispatch(p: Params, signal: AbortSignal | undefined, toolCallId: string): Promise<Result> {
    const jobs = p.jobs ?? [];
    const execution = p.execution ?? "wait";
    const strategy = p.strategy ?? "parallel";
    const delivery = p.delivery ?? "brief";
    if (!jobs.length) return reply("dispatch needs at least one job: { agent, task }.", true);
    if (jobs.length > CREW_CAPS.swarmBreadth) {
      return reply(`A dispatch takes at most ${CREW_CAPS.swarmBreadth} jobs and this one has ${jobs.length}. Use fewer jobs, or dispatch the rest once these finish.`, true);
    }
    const roster = readRoster();
    const entries: RosterEntry[] = [];
    for (const job of jobs) {
      const entry = roster.specialists.find((s) => s.id === job.agent);
      if (!entry) return reply(`"${job.agent}" is not a specialist. Pick one of: ${roster.specialists.map((s) => s.id).join(", ")}.`, true);
      entries.push(entry);
    }
    const active = listRuns((r) => r.kind === "specialist" && isActive(r));
    const here = active.filter((r) => r.chatId === chatId);
    if (here.length + jobs.length > CREW_CAPS.runningAgentsPerChat) {
      return reply(`This chat already has ${here.length} specialist run(s) going, and the cap is ${CREW_CAPS.runningAgentsPerChat} at once. Wait for one to finish or stop one, then dispatch again.`, true);
    }
    if (active.length + jobs.length > CREW_CAPS.runningAgents) {
      return reply(`Kestrel already has ${active.length} specialist runs going across all chats, and the cap is ${CREW_CAPS.runningAgents} at once. Wait for some to finish, then dispatch again.`, true);
    }
    const sessionIds = entries.map((e) => (e.sessionMode === "persistent" ? `spec-${chatId}-${e.id}` : null));
    for (const [i, sid] of sessionIds.entries()) {
      if (sid && (sessionIds.indexOf(sid) !== i || active.some((r) => r.sessionId === sid) || host.pool.peek(sid)?.running)) {
        return reply(`${entries[i].name} keeps one session for this chat and takes one job at a time, and that session is busy or named twice in this dispatch. Wait for it, or give the other job to someone else.`, true);
      }
    }

    const createdAt = now();
    const runs = jobs.map((job, i) => {
      const id = newRunId("run");
      return createRun<SpecialistRun>({
        id,
        kind: "specialist",
        sessionId: sessionIds[i] ?? `spec-${id}`,
        parentId: chatId,
        chatId,
        workspaceId: host.record.workspaceId,
        agentId: job.agent,
        brief: job.task,
        modelTier: job.model_tier ?? rosterTier(entries[i]) ?? host.record.tier,
        status: "queued",
        execution,
        strategy,
        sessionMode: entries[i].sessionMode ?? "invocation",
        createdAt,
        toolCallId,
        job: i,
      });
    });

    const begin = (run: SpecialistRun, job: Job, previous?: Settled) => {
      const brief = jobBrief(job, previous);
      const data = { runId: run.id, agentId: run.agentId, parentSessionId: chatId, chatId, task: brief, modelTier: run.modelTier };
      return startRun(host.pool, run.id, sessionFor(run), effort(), brief, { type: SPECIALIST_INVOCATION, data });
    };
    const report = (s: Settled) => {
      if (execution === "background") notifyLead(s.run);
      return s;
    };
    const chain = async () => {
      const out: Settled[] = [];
      for (const [i, run] of runs.entries()) {
        const prev = out.at(-1);
        const broken = prev && prev.run.status !== "completed";
        const s = broken ? { run: transition(run.id, "skipped", { endedAt: now(), error: `Skipped because the ${prev.run.agentId} step ended ${prev.run.status}.` }), text: "" } : await begin(run, jobs[i], prev);
        out.push(report(s));
      }
      return out;
    };
    const all = strategy === "chain" ? chain() : Promise.all(runs.map((run, i) => begin(run, jobs[i]).then(report)));

    if (execution === "background") {
      // In job order: runs of one dispatch share createdAt, so a listing would order them arbitrarily.
      const started = runs.map((x) => readRun(x.id) ?? x);
      return json({
        execution,
        strategy,
        delivery,
        runs: started.map((r) => ({ run: r.id, agent: r.agentId, status: r.status })),
        note: "Each specialist reports back with an agent-update message when it ends. Use runs, status or result to check on them, and stop to cancel one.",
      });
    }
    const onAbort = () => void Promise.all(runs.map((r) => stopRun(host.pool, r.id)));
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const settled = await all;
      return json({ execution, strategy, delivery, results: settled.map((s) => resultView(s.run, s.text, delivery)) });
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  const handlers: Partial<Record<Params["action"], (p: Params, signal: AbortSignal | undefined, toolCallId: string) => Promise<Result>>> = {
    async roster() {
      const roster = readRoster();
      const busy = new Set(mine().filter(isActive).map((r) => r.agentId));
      return json(
        roster.specialists.map((s) => ({
          agent: s.id,
          name: s.name,
          role: s.role,
          tier: rosterTier(s) ?? host.record.tier,
          session_mode: s.sessionMode ?? "invocation",
          busy: busy.has(s.id),
          description: s.description,
        })),
      );
    },
    dispatch,
    async runs() {
      const runs = mine().reverse().slice(0, 20);
      if (!runs.length) return reply("No specialist runs in this chat yet.");
      return json(runs.map((r) => ({ run: r.id, agent: r.agentId, status: r.status, execution: r.execution, strategy: r.strategy, created_at: r.createdAt, ended_at: r.endedAt, preview: r.preview })));
    },
    async status(p) {
      const found = target(p);
      if (typeof found === "string") return reply(found, true);
      const r = found[found.length - 1];
      return json({
        run: r.id,
        agent: r.agentId,
        status: r.status,
        session: r.sessionId,
        session_mode: r.sessionMode,
        tier: r.modelTier,
        execution: r.execution,
        strategy: r.strategy,
        task: cut(r.brief, 300),
        started_at: r.startedAt,
        ended_at: r.endedAt,
        preview: r.preview,
        output_ref: r.outputRef,
        error: r.error,
      });
    },
    async result(p) {
      const found = target(p);
      if (typeof found === "string") return reply(found, true);
      const r = found[found.length - 1];
      if (isActive(r)) return reply(`${r.agentId}'s run ${r.id} is still ${r.status}. Its result arrives when it ends.`);
      return json(resultView(r, readOutput(r), p.delivery ?? "full"));
    },
    async stop(p) {
      const found = target(p);
      if (typeof found === "string") return reply(found, true);
      const live = found.filter(isActive);
      if (!live.length) return reply(`Nothing to stop: ${found.map((r) => `${r.id} already ${r.status}`).join(", ")}.`);
      const stopped = await Promise.all(live.map((r) => stopRun(host.pool, r.id)));
      return json(stopped.flatMap((r) => (r ? [{ run: r.id, agent: r.agentId, status: r.status }] : [])));
    },
    async message(p) {
      if (!p.message?.trim()) return reply("message needs the text to send.", true);
      const found = target(p);
      if (typeof found === "string") return reply(found, true);
      const running = found.filter((r) => r.status === "running");
      if (!running.length) return reply(`No running run to message (${found.map((r) => `${r.id} is ${r.status}`).join(", ")}). Dispatch a new job instead.`, true);
      for (const r of running) await messageRun(host.pool, r, p.message.trim(), "steer");
      return reply(`Sent to ${running.map((r) => `${r.agentId} (${r.id})`).join(", ")}; it arrives after their current step.`);
    },
  };

  return (pi) => {
    pi.registerTool(
      defineTool({
        name: "agents",
        label: "Agents",
        description: DESCRIPTION,
        parameters: Params,
        async execute(toolCallId, params, signal) {
          const handler = handlers[params.action];
          if (!handler) {
            return reply(`The agents action "${params.action}" is not built yet in Kestrel. Built actions: ${Object.keys(handlers).join(", ")}.`, true);
          }
          return handler(params, signal, toolCallId);
        },
      }),
    );
  };
}
