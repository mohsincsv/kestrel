import type { Direction, Metrics, RunStopReason, RunSummary, ScorePoint } from "./swarm.js";

export const epochLabel = (epoch: number) => `v${epoch}`;

export function fmtScore(n: number): string {
  if (!Number.isFinite(n)) return "n/a";
  const abs = Math.abs(n);
  const digits = abs >= 1000 ? 0 : abs >= 100 ? 1 : abs >= 10 ? 2 : 3;
  return String(Number(n.toFixed(digits)));
}

export const fmtScoreUnit = (n: number, unit: string | null | undefined) => (unit ? `${fmtScore(n)} ${unit}` : fmtScore(n));

export function fmtUsd(n: number): string {
  if (n === 0) return "$0";
  if (n > 0 && n < 0.00005) return "<$0.0001";
  return `$${n.toFixed(n < 0.01 ? 4 : n < 1 ? 3 : 2)}`;
}

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function fmtMetrics(metrics: Metrics): string {
  return Object.entries(metrics)
    .map(([k, v]) => `${k} ${fmtScore(v)}`)
    .join(" · ");
}

export interface Change {
  /** Relative change of the head against the seed, as a signed percent. Positive means the head is better. */
  percent: number;
  better: boolean;
}

/** How much better (or worse) the head is than the seed, in the program's own direction. Null until a head and a seed exist. */
export function changeAgainstSeed(direction: Direction, history: ScorePoint[]): Change | null {
  if (history.length < 2) return null;
  const seed = history[0].score;
  const head = history[history.length - 1].score;
  if (seed === 0) return null;
  const raw = ((head - seed) / Math.abs(seed)) * 100;
  const gain = direction === "minimize" ? -raw : raw;
  return { percent: gain, better: gain > 0 };
}

export const fmtChange = (c: Change) => `${c.percent >= 0 ? "+" : "-"}${Math.abs(c.percent).toFixed(1)}%`;

export const STOP_WORDS: Record<RunStopReason, string> = {
  "waves-done": "All waves ran",
  "target-reached": "Target reached",
  stagnated: "Stagnated",
  "spend-cap": "Spend cap hit",
  "model-unavailable": "Model unavailable",
  "stopped-by-owner": "Stopped by you",
  interrupted: "Interrupted",
  error: "Error",
};

export type RunTone = "run" | "ok" | "warn" | "bad" | "idle";

export function runTone(run: Pick<RunSummary, "status" | "stopReason">): RunTone {
  if (run.status === "running") return "run";
  if (run.stopReason === "waves-done" || run.stopReason === "target-reached") return "ok";
  if (run.stopReason === "error") return "bad";
  if (run.stopReason === "spend-cap" || run.stopReason === "model-unavailable" || run.stopReason === "stagnated" || run.stopReason === "interrupted") return "warn";
  return "idle";
}

export const runStatusText = (run: Pick<RunSummary, "status" | "stopReason">) => (run.status === "running" ? "Running" : STOP_WORDS[run.stopReason ?? "error"]);
