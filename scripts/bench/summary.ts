import type { Direction, RunSettings, RunStopReason } from "../../shared/swarm.js";
import { fmtDuration, fmtScore, fmtUsd } from "../../shared/swarm-format.js";

/** One shape of swarm: what it changes in program.json and in the run's settings. */
export interface Arm {
  name: string;
  program?: Record<string, unknown>;
  run?: Partial<RunSettings>;
}

export interface ArmRun {
  arm: string;
  repeat: number;
  runId: string;
  startScore: number;
  bestScore: number;
  promotions: number;
  tried: number;
  verified: number;
  spendUsd: number;
  ms: number;
  stopReason: RunStopReason;
  /** The end of every wave. */
  curve: Array<{ spendUsd: number; tried: number; bestScore: number }>;
}

/** An arm that spent less than this share of the money had an easier or a shorter run than the rest. */
const SPENT_ENOUGH = 0.8;

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** How often two arms that do not differ would still separate completely, in either direction, with `a` and `b` repeats. */
export function luck(a: number, b: number): number {
  let ways = 1;
  for (let i = 1; i <= a; i++) ways = (ways * (b + i)) / i;
  return Math.min(1, 2 / ways);
}

const percent = (share: number) => `${share < 0.095 ? Number((share * 100).toFixed(1)) : Math.round(share * 100)}%`;

export interface Comparison {
  arms: Arm[];
  runs: ArmRun[];
  direction: Direction;
  unit: string | null;
  capUsd: number;
  explore: string[];
}

export function summarize({ arms, runs, direction, unit, capUsd, explore }: Comparison): string {
  const of = (arm: Arm) => runs.filter((r) => r.arm === arm.name);
  const beats = (a: number, b: number) => (direction === "minimize" ? a < b : a > b);
  const spread = (xs: number[]) => `${fmtScore(median(xs))} (${fmtScore(Math.min(...xs))} to ${fmtScore(Math.max(...xs))})`;
  const seen = arms.filter((a) => of(a).length);
  const rows = seen.map((arm) => {
    const rs = of(arm);
    const mid = (pick: (r: ArmRun) => number) => median(rs.map(pick));
    return `| ${arm.name} | ${rs.length} | ${spread(rs.map((r) => r.bestScore))} | ${mid((r) => r.promotions)} | ${mid((r) => r.tried)} | ${fmtUsd(mid((r) => r.spendUsd))} | ${fmtDuration(mid((r) => r.ms))} |`;
  });

  const [base, ...rest] = seen;
  let anyByLuck = 0;
  const verdicts = rest.map((arm) => {
    const [ours, theirs] = [of(arm).map((r) => r.bestScore), of(base).map((r) => r.bestScore)];
    anyByLuck += luck(ours.length, theirs.length);
    const chance = `Two arms that do not differ would separate like this ${percent(luck(ours.length, theirs.length))} of the time.`;
    if (ours.every((a) => theirs.every((b) => beats(a, b)))) return `- **${arm.name}** ended better than ${base.name} in every repeat. ${chance}`;
    if (ours.every((a) => theirs.every((b) => beats(b, a)))) return `- **${arm.name}** ended worse than ${base.name} in every repeat. ${chance}`;
    return `- **${arm.name}** shows no difference from ${base.name}: their repeats overlap.`;
  });
  if (rest.length > 1) verdicts.push("", `That is ${rest.length} comparisons, so the chance that luck alone separates at least one of them is up to ${percent(Math.min(1, anyByLuck))}.`);
  const short = seen.filter((arm) => median(of(arm).map((r) => r.spendUsd)) < capUsd * SPENT_ENOUGH);

  return [
    `Each run started from the same seed and could spend ${fmtUsd(capUsd)}. Exploring ran on ${explore.join(" and ") || "an unnamed model"}. ${direction === "minimize" ? "Lower" : "Higher"} is better. Scores are the median of the repeats, with the lowest and the highest.`,
    "",
    `| Shape | Runs | Best score${unit ? `, ${unit}` : ""} | Promotions | Tried | Spent | Time |`,
    "|---|---|---|---|---|---|---|",
    ...rows,
    "",
    ...verdicts,
    ...(short.length ? ["", `Not an equal comparison: ${short.map((a) => a.name).join(", ")} spent well under the cap.`] : []),
    "",
  ].join("\n");
}
