import type { CrewRun, CrewRunStatus } from "../../shared/types.js";
import type { UpdateLine } from "../../shared/update-line.js";

// The words for one agent-update or task-update line. The line says what
// happened; the run record, when the chat has it, adds what the line leaves out (a task's output or error) and the
// session a click opens.

export interface UpdateRow {
  agentId: string;
  /** "Scout finished", "Task sort-notes failed". */
  headline: string;
  /** The output's first words, or what went wrong. */
  detail: string;
  status: CrewRunStatus;
  /** The run's session, when known: what clicking the row opens. */
  sessionId?: string;
}

const VERB: Record<CrewRunStatus, string> = {
  completed: "finished",
  failed: "failed",
  stopped: "was stopped",
  skipped: "was skipped",
  running: "started",
  queued: "is queued",
};

const statusOf = (raw: string | undefined): CrewRunStatus | null => (raw && raw in VERB ? (raw as CrewRunStatus) : null);

/** Which run a line is about, among the runs the receiving session started. A task id can be reused, so a task line means the newest such task started before the line arrived. */
export function runOfLine(line: UpdateLine, runs: CrewRun[] | undefined, arrivedAt: string): CrewRun | undefined {
  if (line.type === "agent-update") return runs?.find((r) => r.id === line.fields.run);
  if (line.type === "task-update") return runs?.filter((r) => r.kind === "task" && r.taskId === line.fields.task && r.createdAt <= arrivedAt).at(-1);
  return undefined;
}

/** Null for a line of another kind, or one too damaged to name who and what. */
export function describeUpdate(line: UpdateLine, run: CrewRun | undefined, nameOf: (agentId: string) => string): UpdateRow | null {
  const f = line.fields;
  const status = statusOf(f.status);
  if (!status || !f.agent) return null;
  const failedOrOutput = (error: string | undefined, output: string | undefined) => (status === "failed" ? (error ?? "") : (output ?? ""));
  if (line.type === "agent-update") {
    return { agentId: f.agent, headline: `${nameOf(f.agent)} ${VERB[status]}`, detail: failedOrOutput(f.error ?? run?.error, f.output ?? run?.preview), status, sessionId: run?.sessionId };
  }
  if (line.type === "task-update" && f.task) {
    return { agentId: f.agent, headline: `Task ${f.task} ${VERB[status]}`, detail: failedOrOutput(run?.error, run?.preview), status, sessionId: run?.sessionId };
  }
  return null;
}
