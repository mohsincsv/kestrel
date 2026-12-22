import type { ArtifactRef } from "../../shared/swarm.js";
import { changedPaths, diffTrees, isProtected } from "./change-set.js";
import type { FileMap } from "./program-store.js";
import type { ExecResult, Probe, Sandbox } from "./sandbox.js";
import type { VerifierGate } from "./verifier-gate.js";

/** How often one trajectory may score its own copy, and how often it may run code of its own. */
export const MAX_CHECKS = 5;
export const MAX_PROBES = 10;
/** How long a worker's own code may run. */
export const PROBE_MS = 10_000;

export type CheckOutcome =
  /** `parentScore` is the parent's on the same rung. Rung 0 has its own scale, so the score a handoff quotes cannot be compared with it. */
  | { kind: "scored"; pass: boolean; score?: number; parentScore?: number }
  | { kind: "unchanged" }
  /** The copy changes paths the gate would reject it for. */
  | { kind: "protected"; paths: string[] }
  /** The parent itself does not pass rung 0 without the holdout, so a check would say nothing. */
  | { kind: "unavailable" }
  | { kind: "none-left" };

/** What a worker may try on its own copy before it submits. Nothing here is evidence: the gate judges the submission from scratch. */
export interface Tries {
  check(): Promise<CheckOutcome>;
  probe(p: Probe): Promise<ExecResult | "none-left">;
}

export interface TriesDeps {
  gate: Pick<VerifierGate, "tryRung0" | "withSlot">;
  box: Pick<Sandbox, "snapshot" | "probe">;
  parent: ArtifactRef;
  parentFiles: FileMap;
  protectedPaths: string[];
  /** Aborted when the lease expires or the owner stops the run. */
  signal: AbortSignal;
  /** Extends the lease, called while a try is waiting or running. */
  renew: () => void;
  leaseMs: number;
  onCheck: (result: { pass: boolean; score?: number }) => void;
  onProbe: () => void;
}

/** One trajectory's tries. They take the gate's own slots, so workers trying things never add load beyond the run's `concurrency`. */
export class WorkerTries implements Tries {
  private checks = 0;
  private probes = 0;

  constructor(private readonly deps: TriesDeps) {}

  private async held<T>(job: () => Promise<T>): Promise<T> {
    const { renew, leaseMs } = this.deps;
    renew();
    const beat = setInterval(renew, Math.max(100, leaseMs / 3));
    try {
      return await job();
    } finally {
      clearInterval(beat);
      renew();
    }
  }

  async check(): Promise<CheckOutcome> {
    const { gate, box, parent, parentFiles, protectedPaths, signal, onCheck } = this.deps;
    const files = box.snapshot();
    const changed = changedPaths(diffTrees(parentFiles, files));
    if (!changed.length) return { kind: "unchanged" };
    const blocked = changed.filter((p) => isProtected(p, protectedPaths));
    if (blocked.length) return { kind: "protected", paths: blocked };
    if (this.checks >= MAX_CHECKS) return { kind: "none-left" };
    this.checks++;
    return this.held(async () => {
      const base = await gate.tryRung0(parent, signal);
      if (!base.pass) return { kind: "unavailable" };
      const { pass, score } = await gate.tryRung0(files, signal);
      const result = { pass, ...(pass && score !== undefined ? { score } : {}) };
      onCheck(result);
      return { kind: "scored", ...result, ...(base.score === undefined ? {} : { parentScore: base.score }) };
    });
  }

  async probe(p: Probe): Promise<ExecResult | "none-left"> {
    const { gate, box, signal, onProbe } = this.deps;
    if (this.probes >= MAX_PROBES) return "none-left";
    this.probes++;
    onProbe();
    return this.held(() => gate.withSlot(() => box.probe(p, { timeoutMs: PROBE_MS, signal })));
  }
}
