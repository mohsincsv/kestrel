import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { SessionRecord, TaskRun } from "../../../shared/types.js";
import { readRoster } from "../../engine/crew.js";
import { createRun, isActive, listRuns, messageRun, newRunId, readOutput, startRun, stopRun } from "../crew-runs.js";
import type { SessionHost } from "../host.js";
import { TASK_CALLER_LIMITS } from "../kinds.js";
import { now, reply, stringEnum, updateLine } from "./util.js";

// The tasks tool (background work in its own pool session of kind
// "task", tracked as a TaskRun record. When a task settles, its starter gets a task-update line.

export const TASK_CAPS = { total: 12, perChat: 5 } as const;
const REPORT_CHARS = 1200;

const ACTIONS = ["create_task", "list_tasks", "task_status", "steer_task", "follow_up_task", "stop_task", "resume_task", "integrate_task", "discard_task"] as const;

const Params = Type.Object({
  action: stringEnum(ACTIONS),
  task_id: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Your short name for the task, such as fix-tests." })),
  agent: Type.Optional(Type.String({ description: "Who does the task: a roster id. Defaults to you." })),
  task: Type.Optional(Type.String({ minLength: 1, description: "What to do. It must stand on its own: the task can't see this conversation." })),
  context: Type.Optional(Type.String({ description: "Background the task needs: files, findings, constraints." })),
  completion: Type.Optional(Type.String({ description: "What done looks like." })),
  isolation: Type.Optional(stringEnum(["workspace", "worktree"] as const)),
  message: Type.Optional(Type.String({ minLength: 1, description: "For steer_task and follow_up_task." })),
});
type Params = Static<typeof Params>;
type Result = ReturnType<typeof reply>;

const DESCRIPTION = [
  "Background tasks that run in their own session and report back.",
  "`create_task` starts one (`task_id`, `task`, and optionally `agent`, `context`, `completion`); a task-update message reaches you when it ends.",
  "`list_tasks` lists yours, `task_status` shows one and its report, `steer_task` and `follow_up_task` send a running task a `message` (now, or after its current work), and `stop_task` cancels it.",
  `At most ${TASK_CAPS.perChat} tasks running per chat.`,
].join(" ");

const json = (value: unknown) => reply(JSON.stringify(value, null, 2));
const cut = (text: string, n: number) => (text.length > n ? `${text.slice(0, n)}…` : text);

/** The session a task runs in: the caller's workspace and tier, minus the tools the caller's kind does not pass on. */
function taskSession(caller: SessionRecord, id: string, agentId: string, createdAt: string): SessionRecord {
  const loses = TASK_CALLER_LIMITS[caller.kind]?.childLoses;
  return { id, kind: "task", agentId, workspaceId: caller.workspaceId, cwd: caller.cwd, parentId: caller.id, tier: caller.tier, createdAt, ...(loses?.length ? { disabledTools: [...loses] } : {}) };
}

function taskBrief(p: Params & { task_id: string; task: string }): string {
  return [`Task "${p.task_id}":`, p.task.trim(), p.context?.trim() ? `Context:\n${p.context.trim()}` : "", p.completion?.trim() ? `Done means: ${p.completion.trim()}` : ""].filter(Boolean).join("\n\n");
}

export function taskTools(host: SessionHost): ExtensionFactory {
  const caller = host.record;
  const effort = () => host.read()?.effort ?? "medium";
  const mine = () => listRuns((r) => r.kind === "task" && r.parentId === caller.id) as TaskRun[];
  const find = (taskId: string | undefined): TaskRun | string => {
    if (!taskId) return "Name the task with task_id.";
    return mine().filter((r) => r.taskId === taskId).at(-1) ?? `No task "${taskId}" here. list_tasks shows the tasks you started.`;
  };
  const notifyStarter = (run: TaskRun) => {
    const line = updateLine("task-update", { task: run.taskId, agent: run.agentId, status: run.status });
    host.pool.notify(caller.id, line).catch((err) => console.error(`[bridge] task update for ${caller.id} failed`, err));
  };
  const send = async (p: Params, mode: "steer" | "followUp"): Promise<Result> => {
    const run = find(p.task_id);
    if (typeof run === "string") return reply(run, true);
    if (!p.message?.trim()) return reply("Give the message to send.", true);
    if (!(await messageRun(host.pool, run, p.message.trim(), mode))) return reply(`Task "${run.taskId}" is ${run.status}, so there is nothing to send to. Start a new task instead.`, true);
    return reply(mode === "steer" ? `Sent to "${run.taskId}"; it arrives after its current step.` : `Queued for "${run.taskId}"; it arrives once its current work is done.`);
  };

  const handlers: Partial<Record<Params["action"], (p: Params, toolCallId: string) => Promise<Result>>> = {
    async create_task(p, toolCallId) {
      if (p.isolation === "worktree") return reply('isolation "worktree" is not built yet in Kestrel. Use "workspace" (the default), which runs the task in this workspace.', true);
      const taskId = p.task_id?.trim();
      const task = p.task?.trim();
      if (!taskId || !task) return reply("create_task needs a task_id and a task.", true);
      const roster = readRoster();
      const agentId = p.agent ?? caller.agentId;
      const crew = [roster.lead.id, ...roster.specialists.map((s) => s.id)];
      if (!crew.includes(agentId)) return reply(`"${agentId}" is not on the crew. Pick one of: ${crew.join(", ")}.`, true);
      const active = listRuns((r) => r.kind === "task" && isActive(r)) as TaskRun[];
      const here = active.filter((r) => r.chatId === caller.id);
      if (here.length >= TASK_CAPS.perChat) return reply(`You already have ${here.length} tasks running here, and the cap is ${TASK_CAPS.perChat}. Wait for one to end or stop one first.`, true);
      if (active.length >= TASK_CAPS.total) return reply(`Kestrel already has ${active.length} tasks running across all chats, and the cap is ${TASK_CAPS.total}. Wait for some to end first.`, true);
      if (here.some((r) => r.taskId === taskId)) return reply(`A task named "${taskId}" is still running. Pick another task_id, or steer that one.`, true);

      const id = newRunId("task");
      const createdAt = now();
      const brief = taskBrief({ ...p, task_id: taskId, task });
      createRun<TaskRun>({ id, kind: "task", sessionId: id, parentId: caller.id, chatId: caller.id, workspaceId: caller.workspaceId, agentId, brief, modelTier: caller.tier, status: "queued", taskId, createdAt, toolCallId });
      void startRun(host.pool, id, taskSession(caller, id, agentId, createdAt), effort(), brief).then((s) => notifyStarter(s.run as TaskRun));
      return reply(`Started task "${taskId}" (${id}) with ${agentId} on the ${caller.tier} tier. It runs in the background; a task-update message reaches you when it ends, and task_status shows its report then.`);
    },
    async list_tasks() {
      const runs = mine().reverse().slice(0, 20);
      if (!runs.length) return reply("No tasks yet.");
      return json(runs.map((r) => ({ task: r.taskId, id: r.id, agent: r.agentId, status: r.status, created_at: r.createdAt, ended_at: r.endedAt, preview: r.preview })));
    },
    async task_status(p) {
      const run = find(p.task_id);
      if (typeof run === "string") return reply(run, true);
      const report = isActive(run) ? "" : readOutput(run);
      return json({
        task: run.taskId,
        id: run.id,
        agent: run.agentId,
        status: run.status,
        tier: run.modelTier,
        started_at: run.startedAt,
        ended_at: run.endedAt,
        ...(report ? { report: cut(report, REPORT_CHARS) } : {}),
        output_ref: run.outputRef,
        error: run.error,
      });
    },
    steer_task: (p) => send(p, "steer"),
    follow_up_task: (p) => send(p, "followUp"),
    async stop_task(p) {
      const run = find(p.task_id);
      if (typeof run === "string") return reply(run, true);
      if (!isActive(run)) return reply(`Task "${run.taskId}" already ended (${run.status}).`);
      const stopped = await stopRun(host.pool, run.id);
      return reply(`Task "${run.taskId}" is ${stopped?.status ?? "gone"}.`);
    },
  };

  return (pi) => {
    pi.registerTool(
      defineTool({
        name: "tasks",
        label: "Tasks",
        description: DESCRIPTION,
        parameters: Params,
        async execute(toolCallId, params) {
          const limits = TASK_CALLER_LIMITS[caller.kind];
          if (limits && !limits.actions.includes(params.action)) {
            return reply(`From a ${caller.kind} session the tasks tool allows only: ${limits.actions.join(", ")}.`, true);
          }
          const handler = handlers[params.action];
          if (!handler) return reply(`The tasks action "${params.action}" is not built yet in Kestrel. Built actions: ${Object.keys(handlers).join(", ")}.`, true);
          return handler(params, toolCallId);
        },
      }),
    );
  };
}
