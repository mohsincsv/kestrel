import type { Ending, RunStopReason, Strategy, SubmissionRejection, SwarmEvent } from "./swarm.js";
import { epochLabel, fmtScore, fmtUsd } from "./swarm-format.js";

export type EventTone = "info" | "run" | "ok" | "warn" | "bad" | "frontier" | "quiet";

export function workerLabel(trajectoryId: string): string {
  const m = /-w(\d+)-t(\d+)$/.exec(trajectoryId);
  return m ? `${m[1]}.${Number(m[2]) + 1}` : trajectoryId;
}

/** Why a worker's change went no further, after "it" or a number of workers. */
const ENDING: Record<Ending["reason"], string> = {
  "rung-failed": "failed",
  "asha-halved": "ranked below the cut",
  "verifier-tamper": "changed the verifier's files",
  tabu: "repeated a change that had already failed",
  duplicate: "repeated a change made in the same wave",
  "no-change": "changed nothing",
  "invalid-candidate": "left files that were not valid",
  "verifier-error": "could not be judged",
  "merge-conflict": "conflicted with the head",
  "post-merge-failed": "failed after merging onto the head",
  regression: "did not beat the head when measured again",
  "no-improvement": "did not gain enough over the head",
  "stale-epoch": "lost to a head that moved on first",
  stopped: "had not finished when the run stopped",
  "no-answer": "gave no change to judge",
  "max-attempts": "ran out of time on every try",
};
const SUBMISSION: Record<SubmissionRejection, string> = {
  "stale-token": "its lease had been replaced",
  "lease-expired": "its lease had expired",
  "not-leased": "it held no lease",
  "unknown-trajectory": "Kestrel does not know that worker",
  "invalid-candidate": "the files were not valid",
  "verifier-tamper": "it touched the verifier's files",
};
/** What a worker's strategy asks of it, after "to". */
export const STRATEGY: Record<Strategy, string> = {
  refine: "refine the current approach",
  rethink: "try a different approach",
  simplify: "take work away",
  question: "drop an assumption",
};
export const STOP_REASON: Record<RunStopReason, string> = {
  "waves-done": "every planned wave ran",
  "target-reached": "the target score was reached",
  stagnated: "no promotion for too many waves in a row",
  "spend-cap": "a spend cap was reached",
  "model-unavailable": "the model could not be reached",
  "stopped-by-owner": "you stopped it",
  interrupted: "Kestrel restarted before it finished",
  error: "it hit an error",
};

/** One quoted line of at most 160 characters. A candidate may have written part of it, so nothing in it can move a terminal's cursor. */
function quoted(note: string): string {
  const line = note.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return `"${line.length > 160 ? `${line.slice(0, 159)}…` : line}"`;
}

/** A group of workers that ended the same way. */
export const endingText = (e: Ending): string => `${e.count} ${ENDING[e.reason]}${e.rung === null ? "" : ` at rung ${e.rung}`}${e.note ? `, the latest with ${quoted(e.note)}` : ""}`;

export function describe(e: SwarmEvent): { text: string; tone: EventTone } {
  switch (e.type) {
    case "run-started":
      return { text: `Run started from ${epochLabel(e.epoch)}: ${e.settings.waves} waves of ${e.settings.waveSize}.`, tone: "info" };
    case "wave-started":
      return { text: `Wave ${e.wave} started with ${e.size} workers on the ${e.exploreTier} tier.`, tone: "info" };
    case "trajectory-leased":
      return { text: `Worker ${workerLabel(e.trajectoryId)} took a lease on island ${e.island + 1}${e.brief ? ` to ${STRATEGY[e.brief.strategy]}` : ""}${e.brief?.model ? ` with ${e.brief.model.model}` : ""}${e.attempt > 1 ? `, try ${e.attempt}` : ""}.`, tone: "run" };
    case "lease-expired":
      return { text: `Worker ${workerLabel(e.trajectoryId)} ran out of time and lost its lease.`, tone: "warn" };
    case "lease-reclaimed":
      return { text: `A new worker took over ${workerLabel(e.trajectoryId)}, try ${e.attempt}.`, tone: "warn" };
    case "self-check":
      return { text: `Worker ${workerLabel(e.trajectoryId)} tried its change on rung 0: ${e.pass ? `it passed${e.score === undefined ? "" : `, score ${fmtScore(e.score)}`}` : "it failed"}.`, tone: "quiet" };
    case "trajectory-submitted":
      return { text: `Worker ${workerLabel(e.trajectoryId)} submitted a change to ${e.changedPaths.slice(0, 2).join(", ") || "no files"}${e.changedPaths.length > 2 ? ` and ${e.changedPaths.length - 2} more` : ""}.`, tone: "run" };
    case "submission-rejected":
      return { text: `Worker ${workerLabel(e.trajectoryId)}'s submission was refused: ${SUBMISSION[e.reason]}.`, tone: "bad" };
    case "rung-passed":
      return { text: `Worker ${workerLabel(e.trajectoryId)} passed rung ${e.rung}${e.score === undefined ? "" : `, score ${fmtScore(e.score)}`}.`, tone: "ok" };
    case "rung-failed":
      return { text: `Worker ${workerLabel(e.trajectoryId)} failed rung ${e.rung}${e.note ? `: ${e.note}` : ""}.`, tone: "bad" };
    case "rung-pruned":
      return { text: `Worker ${workerLabel(e.trajectoryId)} was dropped${e.rung === null ? "" : ` at rung ${e.rung}`}: it ${ENDING[e.reason]}.`, tone: "quiet" };
    case "aspiration":
      return { text: `Worker ${workerLabel(e.trajectoryId)} repeats a change that failed before, but its score ${fmtScore(e.score)} beats the best seen, so it goes on.`, tone: "warn" };
    case "queued":
      return { text: `Worker ${workerLabel(e.trajectoryId)} is waiting in the promotion queue, place ${e.position}.`, tone: "ok" };
    case "merged":
      return { text: e.clean ? `Worker ${workerLabel(e.trajectoryId)}'s change merged onto the head cleanly.` : `Worker ${workerLabel(e.trajectoryId)}'s change conflicts with the head in ${e.conflicts.join(", ")}.`, tone: e.clean ? "ok" : "warn" };
    case "promoted":
      return { text: `Promoted: worker ${workerLabel(e.trajectoryId)} moved the head to ${epochLabel(e.epoch)}, score ${fmtScore(e.score)}, from ${fmtScore(e.previousScore)}${e.whole ? ", replacing the old head whole" : ""}.`, tone: "frontier" };
    case "elite-kept":
      return { text: `Worker ${workerLabel(e.trajectoryId)}'s design earned a place on island ${e.island + 1} with score ${fmtScore(e.score)}.`, tone: "ok" };
    case "promotion-rejected":
      return { text: `Worker ${workerLabel(e.trajectoryId)} was not promoted: it ${ENDING[e.reason]}.`, tone: "bad" };
    case "synthesis":
      return { text: `Combining winners: ${e.outcome === "queued" ? "a combined change went to the queue" : e.outcome === "empty" ? "the model found nothing worth combining" : e.outcome === "skipped" ? "skipped" : "it failed"}${e.detail ? ` (${e.detail})` : ""}.`, tone: e.outcome === "failed" ? "bad" : "info" };
    case "audit":
      return { text: `Audit of worker ${workerLabel(e.trajectoryId)}: ${e.pass ? "passed" : "failed"}. ${e.reason}`, tone: e.pass ? "ok" : "bad" };
    case "spend":
      return { text: `Model call for ${e.purpose} on ${e.tier ? `the ${e.tier} tier` : e.model} cost ${fmtUsd(e.costUsd)}. This run has spent ${fmtUsd(e.runUsd)}.`, tone: "quiet" };
    case "cascade-escalated":
      return { text: `No promotion for a while, so exploring moves from the ${e.from} tier to the ${e.to} tier.`, tone: "warn" };
    case "wave-ended":
      return { text: `Wave ${e.wave} ended: ${e.stats.promoted} promoted, ${e.stats.passed} passed, ${e.stats.pruned} dropped, ${e.stats.rejected} rejected${e.stats.kept ? ` (${e.stats.kept} kept on an island)` : ""}. Best score ${fmtScore(e.stats.bestScore)} at ${epochLabel(e.stats.epoch)}.`, tone: "info" };
    case "run-stopped":
      return { text: `Run stopped: ${STOP_REASON[e.reason]}.${e.detail ? ` ${e.detail}` : ""}`, tone: e.reason === "error" ? "bad" : "info" };
  }
}
