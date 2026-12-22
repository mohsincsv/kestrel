import type { RunCost, Trajectory, TrajectoryCost } from "../../shared/swarm.js";

/** What a trajectory's model calls came to, from the spend ledger. */
export type ModelUse = Pick<TrajectoryCost, "calls" | "inputTokens" | "outputTokens" | "usd">;

export const NO_USE: ModelUse = { calls: 0, inputTokens: 0, outputTokens: 0, usd: 0 };

type Times = Omit<TrajectoryCost, keyof ModelUse>;

const ZERO: TrajectoryCost = { queueMs: 0, workMs: 0, verifyWaitMs: 0, verifyMs: 0, promoteMs: 0, handoffBytes: 0, checks: 0, probes: 0, ...NO_USE };
const FIELDS = Object.keys(ZERO) as Array<keyof TrajectoryCost>;
const WASTED: ReadonlyArray<Trajectory["status"]> = ["failed", "abandoned", "pruned"];

/** Keeps where each trajectory's time went, and joins it with the spend ledger, which alone knows the tokens and the money. */
export class CostBook {
  private times = new Map<string, Times>();

  constructor(private readonly useOf: (trajectoryId: string) => ModelUse) {}

  add(trajectoryId: string, part: Partial<Times>): void {
    const cur = this.times.get(trajectoryId) ?? { ...ZERO };
    for (const [key, value] of Object.entries(part) as Array<[keyof Times, number]>) cur[key] += Math.max(0, value);
    this.times.set(trajectoryId, cur);
  }

  of(trajectoryId: string): TrajectoryCost {
    return { ...ZERO, ...this.times.get(trajectoryId), ...this.useOf(trajectoryId) };
  }

  total(trajectories: readonly Trajectory[]): RunCost {
    const sum: RunCost = { ...ZERO, wastedUsd: 0 };
    for (const t of trajectories) {
      const cost = this.of(t.id);
      for (const f of FIELDS) sum[f] += cost[f];
      if (WASTED.includes(t.status)) sum.wastedUsd += cost.usd;
    }
    return sum;
  }
}
