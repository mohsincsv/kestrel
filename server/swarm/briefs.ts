import type { Brief, ModelRef, ProgramSpec, Strategy } from "../../shared/swarm.js";

/** What each strategy asks of a worker, and how far it is asked to reach: refining is a small step, a new approach has to pay for itself. */
const PLAYS: Record<Strategy, { ask: string; reach: number }> = {
  refine: { reach: 0.1, ask: "Keep the parent's approach and make its weakest part better, in one focused change." },
  rethink: { reach: 0.5, ask: "Replace the parent's approach with a different one. Other workers are polishing the current approach, so a small change to it is no use from you." },
  simplify: { reach: 0.2, ask: "Take work away. Find what the parent does that the objective does not need, and remove it." },
  question: { reach: 0.35, ask: "Find one thing the parent assumes about its input, its limits or its order of work that the objective does not state. Write the version that does without that assumption." },
};

/** The most of a falling score a goal asks to remove, so it never asks for zero. */
const MOST_REMOVED = 0.9;

/**
 * The verified score to ask for. It needs a known end to reach toward: the program's target, or zero for a score that should
 * fall. A rising score with no target may have a ceiling nobody named, so it gets no number. A goal always clears `minImprovement`.
 */
export function goalFor(spec: Pick<ProgramSpec, "direction" | "target" | "minImprovement">, parentScore: number, strategy: Strategy): number | undefined {
  const { reach } = PLAYS[strategy];
  const sign = spec.direction === "maximize" ? 1 : -1;
  const margin = spec.minImprovement * Math.abs(parentScore);
  const round = (n: number) => Number(n.toPrecision(3));
  if (spec.target !== undefined) {
    const gap = (spec.target - parentScore) * sign;
    if (gap <= 0) return undefined;
    return round(parentScore + sign * Math.min(gap, Math.max(gap * reach * 2, margin * 1.1)));
  }
  if (spec.direction === "maximize" || parentScore <= 0) return undefined;
  return round(parentScore * (1 - Math.min(MOST_REMOVED, spec.minImprovement + reach)));
}

/**
 * Gives the workers of a run different briefs. Each choice goes to whatever this wave has used least, so no strategy repeats in
 * a wave until all have been given out, then to what the island and the run have seen least. Angles do the same against the
 * strategy they are paired with, so a long run walks through the pairs. So do models, when the owner added some to explore with.
 */
export class BriefBook {
  private readonly uses = new Map<string, number>();

  constructor(
    private readonly spec: Pick<ProgramSpec, "direction" | "target" | "minImprovement" | "strategies" | "angles">,
    private readonly explorers: readonly ModelRef[] = [],
  ) {}

  private pick<T extends string>(options: readonly T[], scopes: string[]): T {
    const used = (scope: string, o: T) => this.uses.get(`${scope} ${o}`) ?? 0;
    const chosen = options.reduce((best, o) => {
      const scope = scopes.find((s) => used(s, o) !== used(s, best));
      return scope !== undefined && used(scope, o) < used(scope, best) ? o : best;
    });
    for (const s of scopes) this.uses.set(`${s} ${chosen}`, used(s, chosen) + 1);
    return chosen;
  }

  next(wave: number, island: number, parentScore: number): Brief {
    const strategy = this.pick(this.spec.strategies, [`strategy/wave/${wave}`, `strategy/island/${island}`, "strategy/run"]);
    const angle = this.spec.angles.length ? this.pick(this.spec.angles, [`angle/wave/${wave}`, `angle/${strategy}`, "angle/run"]) : undefined;
    // Seat 0 is the explore tier's own model, which the cascade picks.
    const seat = this.explorers.length ? Number(this.pick([0, ...this.explorers.map((_, i) => i + 1)].map(String), [`model/wave/${wave}`, `model/${strategy}`, "model/run"])) : 0;
    const goal = goalFor(this.spec, parentScore, strategy);
    const model = this.explorers[seat - 1];
    return { strategy, ...(model ? { model: { provider: model.provider, model: model.model } } : {}), ...(angle === undefined ? {} : { angle }), ...(goal === undefined ? {} : { goal }) };
  }
}

/** A brief as the worker reads it. */
export function briefText(b: Brief, direction: ProgramSpec["direction"]): string {
  return [
    `Your part: ${PLAYS[b.strategy].ask} Everything the objective asks for must still hold.`,
    b.angle ? `Where to look: ${b.angle}` : "",
    b.goal === undefined ? "" : `Aim for a verified score of ${b.goal} or ${direction === "maximize" ? "higher" : "lower"}.`,
  ].filter(Boolean).join("\n");
}
