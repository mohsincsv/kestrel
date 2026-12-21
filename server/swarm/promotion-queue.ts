import type { ArtifactRef, Metrics, PromotionRejection, QueueItem, SwarmEventInput } from "../../shared/swarm.js";
import { applyChanges, changedPaths, diffTrees, fingerprint, isProtected, merge3 } from "./change-set.js";
import { type FrontierArchive, StaleEpochError } from "./frontier-archive.js";
import type { ProgramStore } from "./program-store.js";
import type { ProgramSpec } from "../../shared/swarm.js";
import type { TabuMemory } from "./tabu-memory.js";
import { RunAbortedError, type VerifierGate } from "./verifier-gate.js";
import { type Synthesizer, SynthesisSkippedError } from "./workers.js";

export interface Winner {
  trajectoryId: string;
  wave: number;
  island: number;
  /** The artifact the candidate was made from. */
  parent: ArtifactRef;
  candidate: ArtifactRef;
  score: number;
  metrics: Metrics;
  changedPaths: string[];
  fingerprint: string;
  /** True when the candidate already passed the whole ladder, so a merge that changes nothing needs no second run. */
  verified: boolean;
  kind: "winner" | "synthesis";
}

export type QueueOutcome = { status: "promoted"; epoch: number; score: number } | { status: "rejected"; reason: PromotionRejection; detail?: string };

/** An outcome with how long the queue worked on the winner, not counting its wait behind others. */
export type SettledOutcome = QueueOutcome & { ms: number };

export interface QueueDeps {
  runId: string;
  programId: string;
  spec: ProgramSpec;
  store: ProgramStore;
  archive: FrontierArchive;
  gate: VerifierGate;
  tabu: TabuMemory;
  synthesizer?: Synthesizer;
  emit: (event: SwarmEventInput) => void;
  signal?: AbortSignal;
}

const MAX_ITEMS = 200;
/** Rung 2 readings of the head and of a candidate taken before every promotion. */
const PAIRS = 3;
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const COMBINABLE: readonly PromotionRejection[] = ["merge-conflict", "post-merge-failed", "regression"];

/**
 * The only writer of the frontier. Winners are handled strictly one at a time: merged onto the head as it is now, re-verified
 * on the merged artifact, and promoted only when green and better than the head.
 */
export class PromotionQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  readonly items: QueueItem[] = [];

  constructor(private readonly deps: QueueDeps) {}

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const run = this.tail.then(job);
    this.tail = run.catch(() => {});
    return run;
  }

  submit(w: Winner): Promise<SettledOutcome> {
    const item = { trajectoryId: w.trajectoryId, candidate: w.candidate, score: w.score, island: w.island, kind: w.kind } as const;
    this.items.push({ ...item, status: "waiting" });
    if (this.items.length > MAX_ITEMS) this.items.shift();
    const slot = () => this.items.findIndex((i) => i.trajectoryId === w.trajectoryId);
    this.deps.emit({ type: "queued", trajectoryId: w.trajectoryId, position: this.pending++ });
    return this.serial(async () => {
      this.pending--;
      this.items[slot()] = { ...item, status: "processing" };
      const started = Date.now();
      const outcome = await this.process(w);
      this.items[slot()] = outcome.status === "promoted" ? { ...item, status: "promoted", epoch: outcome.epoch } : { ...item, status: "rejected", reason: outcome.reason };
      return { ...outcome, ms: Date.now() - started };
    });
  }

  /** Migration and culling run between waves, in line with promotions, against the epoch they find. */
  maintain(wave: number, migrateEvery: number, cullEvery: number): Promise<{ migrated: number; culled: number | null }> {
    return this.serial(async () => {
      const { archive } = this.deps;
      const migrated = wave % migrateEvery === 0 ? archive.migrate(archive.epoch) : 0;
      const culled = wave % cullEvery === 0 ? archive.cull(archive.epoch) : null;
      return { migrated, culled };
    });
  }

  private reject(w: Winner, reason: PromotionRejection, detail?: string): QueueOutcome {
    this.deps.emit({ type: "promotion-rejected", trajectoryId: w.trajectoryId, reason });
    return { status: "rejected", reason, detail };
  }

  /**
   * Reads the head and the merged candidate on rung 2 in turn, `PAIRS` times each, and returns the median of each. A change in the
   * machine's load during the readings lands on both sides, and one odd reading cannot decide. Returns why not when a reading fails.
   */
  private async pairedReadings(head: ArtifactRef, merged: ArtifactRef): Promise<{ head: number; candidate: number } | { failed: "head" | "candidate"; note: string }> {
    const { gate } = this.deps;
    const readings = { head: [] as number[], candidate: [] as number[] };
    for (let i = 0; i < PAIRS; i++) {
      for (const side of i % 2 === 0 ? (["head", "candidate"] as const) : (["candidate", "head"] as const)) {
        const r = await gate.measure(2, side === "head" ? head : merged);
        if (!r.pass || r.score === undefined) return { failed: side, note: r.note ?? "no score" };
        readings[side].push(r.score);
      }
    }
    return { head: median(readings.head), candidate: median(readings.candidate) };
  }

  private async process(w: Winner): Promise<QueueOutcome> {
    const { store, programId, archive, gate, tabu, emit, signal } = this.deps;
    if (signal?.aborted) return this.reject(w, "stopped");
    const head = archive.head;
    const epoch = archive.epoch;
    let merged = w.candidate;
    if (w.parent.id !== head.artifact.id) {
      const result = merge3(store.files(programId, w.parent.id), store.files(programId, head.artifact.id), store.files(programId, w.candidate.id));
      emit({ type: "merged", trajectoryId: w.trajectoryId, clean: result.conflicts.length === 0, conflicts: result.conflicts });
      if (result.conflicts.length) return this.reject(w, "merge-conflict", result.conflicts.join(", "));
      merged = store.putFiles(programId, result.files);
      if (merged.id === head.artifact.id) return this.reject(w, "no-improvement", "the head already contains these changes");
    } else emit({ type: "merged", trajectoryId: w.trajectoryId, clean: true, conflicts: [] });

    if (merged.id !== w.candidate.id || !w.verified) {
      const ladder = await gate.verifyLadder(merged, head.artifact, w.trajectoryId);
      if (!ladder.pass) {
        if (ladder.cause === "stopped") return this.reject(w, "stopped");
        const failure = ladder.results.at(-1)!;
        if (ladder.cause === "failed") tabu.add(w.fingerprint, "post-merge-failed", w.changedPaths, `failed rung ${ladder.rung} after merging onto the head${failure.note ? `: ${failure.note}` : ""}`, ladder.rung);
        return this.reject(w, "post-merge-failed", `rung ${ladder.rung}`);
      }
      return this.promote(w, merged, ladder.metrics, epoch);
    }
    return this.promote(w, merged, w.metrics, epoch);
  }

  private clears(score: number, reference: number, better: boolean): boolean {
    const { archive, spec } = this.deps;
    const margin = spec.minImprovement * Math.abs(reference);
    const [a, b] = better ? [score, reference] : [reference, score];
    return margin > 0 ? (spec.direction === "maximize" ? a - b > margin : b - a > margin) : archive.better(a, b);
  }

  /** Decides on fresh paired readings of the head and the merged candidate, never on the scores recorded earlier under other load. */
  private async promote(w: Winner, merged: ArtifactRef, metrics: Metrics, epoch: number): Promise<QueueOutcome> {
    const { archive, tabu, emit, runId } = this.deps;
    let readings;
    try {
      readings = await this.pairedReadings(archive.head.artifact, merged);
    } catch (err) {
      if (err instanceof RunAbortedError) return this.reject(w, "stopped");
      throw err;
    }
    if ("failed" in readings) {
      if (readings.failed === "candidate") tabu.add(w.fingerprint, "post-merge-failed", w.changedPaths, `failed rung 2 when measured against the head: ${readings.note}`, 2);
      return this.reject(w, "post-merge-failed", `the ${readings.failed} failed rung 2 when measured again: ${readings.note}`);
    }
    const { candidate: score, head: headScore } = readings;
    if (!this.clears(score, headScore, true)) {
      if (this.clears(score, headScore, false)) {
        tabu.add(w.fingerprint, "regression", w.changedPaths, `scored ${score} against the head's ${headScore} once merged`);
        return this.reject(w, "regression", `${score} vs ${headScore}`);
      }
      return this.reject(w, "no-improvement", `${score} is within the margin of the head's ${headScore}`);
    }
    try {
      const head = archive.promote(epoch, { artifact: merged, score, over: headScore, metrics: Object.keys(metrics).length ? metrics : archive.head.metrics, island: w.island, parent: w.parent.id, runId, wave: w.wave });
      emit({ type: "promoted", trajectoryId: w.trajectoryId, epoch: head.epoch, score, previousScore: headScore });
      return { status: "promoted", epoch: head.epoch, score };
    } catch (err) {
      if (err instanceof StaleEpochError) return this.reject(w, "stale-epoch");
      throw err;
    }
  }

  /**
   * Runs a wave's winners through the queue best first. When two or more winners came in and some could not be promoted by their
   * own merge, the synthesis tier is asked to combine them and its result goes through the same queue.
   */
  async settleWave(winners: Winner[], wave: number): Promise<{ outcomes: Map<string, SettledOutcome>; synthesisError?: Error }> {
    const { archive, store, programId, spec, synthesizer, emit, runId, signal } = this.deps;
    const ordered = [...winners].sort((a, b) => (a.score === b.score ? 0 : archive.better(a.score, b.score) ? -1 : 1));
    const outcomes = new Map<string, SettledOutcome>();
    for (const w of ordered) outcomes.set(w.trajectoryId, await this.submit(w));
    const leftovers = ordered.filter((w) => {
      const o = outcomes.get(w.trajectoryId)!;
      return o.status === "rejected" && COMBINABLE.includes(o.reason);
    });
    if (winners.length < 2 || !leftovers.length || !synthesizer || signal?.aborted) return { outcomes };
    const ids = leftovers.map((w) => w.trajectoryId);
    try {
      const head = archive.head;
      const headFiles = store.files(programId, head.artifact.id);
      const changes = await synthesizer.synthesize({
        runId,
        objective: spec.objective,
        protectedPaths: spec.protectedPaths,
        head: headFiles,
        headScore: head.score,
        signal,
        leftovers: leftovers.map((w) => ({
          trajectoryId: w.trajectoryId,
          score: w.score,
          changes: diffTrees(store.files(programId, w.parent.id), store.files(programId, w.candidate.id)),
          why: `${(outcomes.get(w.trajectoryId) as { reason: string }).reason.replace("-", " ")} against the head`,
        })),
      });
      if (!changes || changedPaths(changes).some((p) => isProtected(p, spec.protectedPaths))) {
        emit({ type: "synthesis", trajectoryIds: ids, outcome: changes ? "failed" : "empty", ...(changes ? { detail: "the combined change touches a protected path" } : {}) });
        return { outcomes };
      }
      const candidate = store.putFiles(programId, applyChanges(headFiles, changes));
      emit({ type: "synthesis", trajectoryIds: ids, outcome: "queued" });
      const id = `${runId}-w${wave}-syn`;
      outcomes.set(id, await this.submit({ trajectoryId: id, wave, island: leftovers[0].island, parent: head.artifact, candidate, score: head.score, metrics: head.metrics, changedPaths: changedPaths(changes), fingerprint: fingerprint(changes), verified: false, kind: "synthesis" }));
      return { outcomes };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (err instanceof SynthesisSkippedError) {
        emit({ type: "synthesis", trajectoryIds: ids, outcome: "skipped", detail: error.message });
        return { outcomes };
      }
      emit({ type: "synthesis", trajectoryIds: ids, outcome: "failed", detail: error.message.slice(0, 300) });
      return { outcomes, synthesisError: error };
    }
  }
}
