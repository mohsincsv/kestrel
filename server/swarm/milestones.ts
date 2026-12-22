import type { RunStopReason, SwarmEvent } from "../../shared/swarm.js";
import type { SwarmService } from "./index.js";

const STOP_WORDS: Record<RunStopReason, string> = {
  "waves-done": "all planned waves ran",
  "target-reached": "the target score was reached",
  stagnated: "no promotion for too many waves",
  "spend-cap": "a spend cap was reached",
  "model-unavailable": "the model could not be reached",
  "stopped-by-owner": "you stopped it",
  interrupted: "Kestrel restarted before it finished",
  error: "it hit an error",
};

const score = (n: number) => String(Math.round(n * 1000) / 1000);
const dollars = (n: number) => `USD ${n.toFixed(n < 0.01 ? 4 : n < 1 ? 3 : 2)}`;

/** One plain line for the events the owner wants in the feed: a run starting, a promotion and a run stopping. Everything else is null. */
export function milestoneLine(swarm: SwarmService, e: SwarmEvent): string | null {
  if (e.type !== "run-started" && e.type !== "promoted" && e.type !== "run-stopped") return null;
  const run = swarm.run(e.runId);
  const program = swarm.program(run.programId);
  const name = program.name;
  const unit = program.unit ? ` ${program.unit}` : "";
  if (e.type === "run-started") return `Run ${e.runId} started on ${name}: ${e.settings.waves} waves of ${e.settings.waveSize}, from v${e.epoch}.`;
  if (e.type === "promoted") return `${name} moved to v${e.epoch}: score ${score(e.score)}, from ${score(e.previousScore)}${unit ? ` (${program.unit})` : ""}.`;
  const gain = run.promotions ? `${run.promotions} promotion${run.promotions === 1 ? "" : "s"}, best score ${score(run.bestScore)}${unit} at v${run.epoch}` : `no promotion, still v${run.epoch}`;
  return `Run ${e.runId} on ${name} stopped (${STOP_WORDS[e.reason]}): ${gain}, ${dollars(run.spendUsd)} spent.`;
}

/**
 * Posts a run's milestones to the workspace it was started from. A run started with no workspace stays quiet.
 * A failed post is logged and dropped, because the run must never wait on the feed.
 */
export function watchMilestones(swarm: SwarmService, post: (workspaceId: string, text: string) => Promise<void>): () => void {
  return swarm.subscribeAll((e) => {
    const workspaceId = swarm.originOf(e.runId)?.workspaceId;
    if (!workspaceId) return;
    const line = milestoneLine(swarm, e);
    if (line) post(workspaceId, line).catch((err) => console.error(`[swarm] a milestone was not posted: ${err instanceof Error ? err.message : String(err)}`));
  });
}
