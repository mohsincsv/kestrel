import type { Express } from "express";
import type { RunMessageReceipt } from "../../shared/run-messages.js";
import type { CrewRun, SessionRecord, SpecialistRun } from "../../shared/types.js";
import { crewNames, readRoster } from "../engine/crew.js";
import { ownerFallback } from "../owner.js";
import { getChat, getWorkspace } from "../store.js";
import { createRun, isActive, listRuns, messageRun, newRunId, startRun } from "./crew-runs.js";
import { CREW_CAPS, SPECIALIST_INVOCATION } from "./extensions/crew.js";
import { now, updateLine } from "./extensions/util.js";
import type { PiManagerPool } from "./pool.js";

// The owner's messages to a crew run from its tab. A running specialist or task takes
// the message the way the lead's `agents` `message` does: a steer after its current step, or a follow-up once it is
// done. A specialist that keeps a session for its chat takes a message after it finished as a new run in that session,
// which reports back to the lead like a background dispatch. Everything else stays read-only, and the answer says why.

class RunMessageError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const nameOf = (agentId: string) => {
  const roster = readRoster();
  return [roster.lead, ...roster.specialists].find((a) => a.id === agentId)?.name ?? agentId;
};

/** The newest run a session did; a persistent specialist's session takes many. */
const newestRun = (sessionId: string): CrewRun | undefined => listRuns((r) => r.sessionId === sessionId).at(-1);

/** A new run of a persistent specialist whose last run ended: the same session, chat and tier, reporting to the lead. */
function followUpRun(pool: PiManagerPool, last: SpecialistRun, text: string): SpecialistRun {
  const name = nameOf(last.agentId);
  if (pool.peek(last.sessionId)?.running) throw new RunMessageError(409, `${name} is busy with other work in this session. Try again when it's done.`);
  const active = listRuns((r) => r.kind === "specialist" && isActive(r));
  if (active.some((r) => r.sessionId === last.sessionId)) throw new RunMessageError(409, `${name} already has work queued in this session.`);
  if (active.filter((r) => r.chatId === last.chatId).length >= CREW_CAPS.runningAgentsPerChat) {
    throw new RunMessageError(409, `This chat already has ${CREW_CAPS.runningAgentsPerChat} specialists working, the most at once. Wait for one to finish.`);
  }
  if (active.length >= CREW_CAPS.runningAgents) throw new RunMessageError(409, `Kestrel already has ${CREW_CAPS.runningAgents} specialists working, the most at once. Wait for one to finish.`);
  const ws = getWorkspace(last.workspaceId);
  if (!ws) throw new RunMessageError(409, "This run's workspace is no longer open in Kestrel.");

  const run = createRun<SpecialistRun>({
    id: newRunId("run"),
    kind: "specialist",
    sessionId: last.sessionId,
    parentId: last.parentId,
    chatId: last.chatId,
    workspaceId: last.workspaceId,
    agentId: last.agentId,
    brief: text,
    modelTier: last.modelTier,
    status: "queued",
    execution: "background",
    strategy: "parallel",
    sessionMode: "persistent",
    createdAt: now(),
  });
  const session: SessionRecord = {
    id: run.sessionId,
    kind: "specialist",
    agentId: run.agentId,
    workspaceId: run.workspaceId,
    cwd: ws.path,
    parentId: run.parentId,
    tier: run.modelTier,
    createdAt: last.createdAt,
  };
  const entry = { runId: run.id, agentId: run.agentId, parentSessionId: run.parentId, chatId: run.chatId, task: text, modelTier: run.modelTier };
  void startRun(pool, run.id, session, getChat(run.chatId)?.effort ?? "medium", text, { type: SPECIALIST_INVOCATION, data: entry }).then(({ run: done }) => {
    const line = updateLine("agent-update", { agent: done.agentId, status: done.status, run: done.id, from: "owner", output_ref: done.outputRef, error: done.error?.slice(0, 220), output: done.preview });
    pool.notify(done.parentId, line).catch((err) => console.error(`[bridge] agent update for ${done.parentId} failed`, err));
  });
  return run;
}

async function messageFromOwner(pool: PiManagerPool, sessionId: string, message: string, mode: "steer" | "followUp"): Promise<RunMessageReceipt> {
  const run = newestRun(sessionId);
  if (!run) throw new RunMessageError(409, "This session is not a crew run. A channel conversation reads its thread, so answer there.");
  const name = nameOf(run.agentId);
  const text = `From ${crewNames(ownerFallback()).owner}:\n\n${message}`;
  if (run.status === "running") {
    if (!(await messageRun(pool, run, text, mode))) throw new RunMessageError(409, `${name} just finished. Send it again to start from where it ended.`);
    return { sent: mode, runId: run.id, text };
  }
  if (run.status === "queued") throw new RunMessageError(409, `${name} hasn't started yet. You can message it once it's working.`);
  if (run.kind === "task") throw new RunMessageError(409, "This task has ended. Kestrel can't resume a finished task yet, so ask the lead to start a new one.");
  if (run.sessionMode !== "persistent") throw new RunMessageError(409, `This was a one-off job, and ${name}'s session ended with it. Ask the lead to dispatch ${name} again.`);
  return { sent: "run", runId: followUpRun(pool, run, text).id, text };
}

export function registerRunMessageRoute(app: Express, pool: PiManagerPool): void {
  app.post("/api/runs/:sessionId/message", async (req, res) => {
    try {
      const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
      if (!text) throw new RunMessageError(400, "text is required");
      const mode = req.body?.mode ?? "steer";
      if (mode !== "steer" && mode !== "followUp") throw new RunMessageError(400, 'mode must be "steer" or "followUp"');
      res.status(202).json(await messageFromOwner(pool, String(req.params.sessionId), text, mode));
    } catch (err) {
      res.status(err instanceof RunMessageError ? err.status : 500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
