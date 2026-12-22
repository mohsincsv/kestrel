import { epochLabel, fmtDuration, fmtScore, fmtUsd } from "../../shared/swarm-format.js";
import type { RunReport, SwarmEvent } from "../../shared/swarm.js";
import { describe, endingText, STOP_REASON, workerLabel } from "../../shared/swarm-words.js";
import type { ProgramCheck } from "../swarm/program-check.js";
import type { Overview, StartedRun } from "./operations.js";

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const percent = (share: number): string => `${Number((share * 100).toFixed(1))}%`;
/** A gain measured from zero has no percentage. */
const better = (gain: number): string => (Number.isFinite(gain) && gain !== null ? `, ${percent(gain)} better` : "");
const counted = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export function checkText(c: ProgramCheck): string {
  const lines = [c.name ?? "This folder is not a program yet"];
  for (const r of c.rungs) lines.push(`  rung ${r.rung}  ${r.pass ? "pass" : "fail"}  ${r.score === undefined ? "no score" : `score ${r.score}`}  ${seconds(r.ms)}`);
  if (c.noise !== null && c.minImprovement !== null) lines.push(`  noise   ${percent(c.noise)} over ${c.readings.length} readings of the same files; a promotion needs more than ${percent(c.minImprovement)}`);
  for (const p of c.problems) lines.push(`problem: ${p}`);
  for (const w of c.warnings) lines.push(`warning: ${w}`);
  lines.push(c.ok ? "Ready to run." : "Fix the problems above, then check again.");
  return lines.join("\n");
}

export const startedText = ({ run, program, capUsd }: StartedRun): string =>
  `${run.id} started on ${program.name} (${program.id}), spending at most ${fmtUsd(capUsd)}. It goes on without this command: \`kestrel wait ${run.id}\` follows it, \`kestrel stop ${run.id}\` ends it.`;

const TOLD: ReadonlySet<SwarmEvent["type"]> = new Set(["run-started", "promoted", "cascade-escalated", "wave-ended", "run-stopped"]);

/** The line a follower sees for an event, or null for the ones only the workbench shows. */
export const eventText = (e: SwarmEvent): string | null => (TOLD.has(e.type) ? describe(e).text : null);

export function reportText(r: RunReport, savedTo?: string): string {
  const { run, program } = r;
  const unit = program.unit ? ` ${program.unit}` : "";
  const state = run.status === "running" ? `still going, wave ${run.wavesRun + 1} of ${run.wavesPlanned}` : `${STOP_REASON[run.stopReason ?? "error"]}${run.stopDetail ? `: ${run.stopDetail}` : ""}`;
  const lines = [`${run.id} on ${program.name}: ${state}`];
  if (r.promotions.length) {
    lines.push(`  score   ${fmtScore(run.startScore)} to ${fmtScore(run.bestScore)}${unit}${better(r.gain)}`);
    for (const [i, p] of r.promotions.entries()) lines.push(`  ${i ? "       " : "proof  "} ${epochLabel(p.epoch)} read ${fmtScore(p.score)} beside the old head's ${fmtScore(p.over)}${better(p.gain)} (worker ${workerLabel(p.trajectoryId)})`);
  } else if (run.startEpoch) lines.push(`  score   nothing beat ${epochLabel(run.startEpoch)} at ${fmtScore(run.startScore)}${unit}`);
  for (const [i, e] of r.endings.entries()) lines.push(`  ${i ? "       " : "others "} ${endingText(e)}`);
  if (r.changes.length) lines.push(`  files   ${r.changes.map((c) => `${c.change} ${c.path}`).join(", ")} (against the seed)`);
  const tried = run.coverage ? `, ${counted(run.coverage.tried, "candidate")} tried, ${run.coverage.verified} passed every rung` : "";
  lines.push(`  spent   ${fmtUsd(run.spendUsd)} in ${fmtDuration((run.endedAt ?? Date.now()) - run.startedAt)}, ${run.wavesRun} of ${counted(run.wavesPlanned, "wave")}${tried}`);
  if (savedTo) lines.push(`  saved   ${savedTo}`);
  else if (r.changes.length) lines.push(`  next    kestrel result ${run.id} --out <new folder> writes the best version`);
  return lines.join("\n");
}

export function overviewText(v: Overview): string {
  const names = new Map(v.programs.map((p) => [p.id, p.name]));
  const lines = [
    `engine    ${v.engine === "workbench" ? "inside the open workbench" : "on its own, for the command line"}, home ${v.home}`,
    `jail      ${v.jail === "none" ? "none on this machine, so runs are refused" : v.jail}`,
    ...(v.models ? [`models    explore on ${v.models.explore.join(" and ")}; audit on ${v.models.audit}; combine winners on ${v.models.synthesis}`] : []),
    ...(v.missing.length ? [`          not connected: ${v.missing.join(" and ")}, so runs are refused. Connect a provider in the workbench under Settings, Providers.`] : []),
    `spend     ${fmtUsd(v.spend.todayUsd)} today of ${fmtUsd(v.spend.dailyCapUsd)}, at most ${fmtUsd(v.spend.perRunCapUsd)} a run`,
    `programs  ${v.programs.length ? "" : "none yet"}`.trimEnd(),
    ...v.programs.map((p) => `  ${p.id}  ${p.score === null ? "not run yet" : `${epochLabel(p.epoch!)} at ${fmtScore(p.score)}`}${p.activeRunId ? `, ${p.activeRunId} is going` : ""}`),
    `runs      ${v.runs.length ? "" : "none yet"}`.trimEnd(),
    ...v.runs.map((r) => `  ${r.id}  ${names.get(r.programId) ?? r.programId}: ${r.status === "running" ? `going, wave ${r.wavesRun + 1} of ${r.wavesPlanned}` : STOP_REASON[r.stopReason ?? "error"]}, ${counted(r.promotions, "promotion")}, ${fmtUsd(r.spendUsd)}`),
  ];
  return lines.join("\n");
}
