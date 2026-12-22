import type { ProgramCheck } from "../swarm/program-check.js";

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const percent = (share: number): string => `${Number((share * 100).toFixed(1))}%`;

export function checkText(c: ProgramCheck): string {
  const lines = [c.name ?? "This folder is not a program yet"];
  for (const r of c.rungs) lines.push(`  rung ${r.rung}  ${r.pass ? "pass" : "fail"}  ${r.score === undefined ? "no score" : `score ${r.score}`}  ${seconds(r.ms)}`);
  if (c.noise !== null && c.minImprovement !== null) lines.push(`  noise   ${percent(c.noise)} over ${c.readings.length} readings of the same files; a promotion needs more than ${percent(c.minImprovement)}`);
  for (const p of c.problems) lines.push(`problem: ${p}`);
  for (const w of c.warnings) lines.push(`warning: ${w}`);
  lines.push(c.ok ? "Ready to run." : "Fix the problems above, then check again.");
  return lines.join("\n");
}
