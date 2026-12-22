import type { ArtifactRef, Metrics, PromotionRejection, QueueItem, SwarmEventInput, TabuReason } from "../../shared/swarm.js";
import { applyChanges, changedPaths, diffTrees, fingerprint, isProtected, merge3 } from "./change-set.js";
import { type FrontierArchive, StaleEpochError } from "./frontier-archive.js";
import type { ProgramStore } from "./program-store.js";
import type { ProgramSpec } from "../../shared/swarm.js";
import type { TabuMemory } from "./tabu-memory.js";
import { RunAbortedError, type VerifierGate } from "./verifier-gate.js";
import { SpendCapError } from "./model-cascade.js";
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

type Promoted = { status: "promoted"; epoch: number; score: number };
export type QueueOutcome = Promoted | { status: "rejected"; reason: PromotionRejection; detail?: string; /** It earned a place on its island all the same. */ kept?: true };

/** One try at the head. A try that failed says what it taught, and whether the winner itself is still a sound design. */
interface Miss {
  status: "missed";
  reason: PromotionRejection;
  detail?: string;
  /** What to remember about the winner's change, unless a later try promotes it. */
  lesson?: { reason: TabuReason; note: string; rung?: 0 | 1 | 2 };
  /** False when the winner itself failed, holds nothing the head lacks, or was never judged. */
  sound: boolean;
  /** The winner's own score and the head's, read side by side, when this try took them. */
  readings?: { own: number; head: number };
}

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
/** The run ended or the frontier moved under the try, so nothing more can be decided about the winner. */
const FINAL: readonly PromotionRejection[] = ["stopped", "stale-epoch"];

/**
 * The only writer of the frontier. Winners are handled strictly one at a time: merged onto the head as it is now, re-verified
 * on the merged artifact, and promoted only when green and better than the head. When the merge does not make it, a winner that
 * scored better than the head is tried again as it stands. A sound winner that still loses can take a place on its own island.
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
      this.items[slot()] = outcome.status === "promoted" ? { ...item, status: "promoted", epoch: outcome.epoch } : { ...item, status: "rejected", reason: outcome.reason, ...(outcome.kept ? { kept: true as const } : {}) };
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

  private reject(w: Winner, { reason, detail }: Pick<Miss, "reason" | "detail">, kept = false): QueueOutcome {
    this.deps.emit({ type: "promotion-rejected", trajectoryId: w.trajectoryId, reason });
    return { status: "rejected", reason, detail, ...(kept ? { kept: true as const } : {}) };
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
    const { archive, tabu, emit, runId, signal } = this.deps;
    if (signal?.aborted) return this.reject(w, { reason: "stopped" });
    const merged = await this.tryMerged(w);
    if (merged.status === "promoted") return merged;
    if (FINAL.includes(merged.reason)) return this.reject(w, merged);
    let { readings, sound } = merged;
    // The head's own changes may be what held the merge back. Readings of the winner alone are taken only when it scored better.
    if (sound && !readings && this.clears(w.score, archive.head.score, true)) {
      const whole = await this.tryAt(w, w.candidate, w.metrics, archive.epoch, true);
      if (whole.status === "promoted") return whole;
      if (FINAL.includes(whole.reason)) return this.reject(w, whole);
      ({ readings, sound } = whole);
    }
    if (merged.lesson) tabu.add(w.fingerprint, merged.lesson.reason, w.changedPaths, merged.lesson.note, merged.lesson.rung);
    const elite = { artifact: w.candidate, score: readings?.own ?? w.score, metrics: w.metrics, island: w.island, parent: w.parent.id, runId, wave: w.wave };
    const from = w.parent.id === archive.head.artifact.id ? (readings?.head ?? archive.head.score) : archive.elite(w.island, w.parent.id)?.score;
    const kept = sound && archive.keep(archive.epoch, elite, from === undefined || this.clears(elite.score, from, true));
    if (kept) emit({ type: "elite-kept", trajectoryId: w.trajectoryId, island: w.island, score: elite.score });
    return this.reject(w, merged, kept);
  }

  /** Tries the winner's change on top of the head as it is now. */
  private async tryMerged(w: Winner): Promise<Promoted | Miss> {
    const { store, programId, archive, gate, emit } = this.deps;
    const head = archive.head;
    const epoch = archive.epoch;
    let merged = w.candidate;
    if (w.parent.id !== head.artifact.id) {
      const result = merge3(store.files(programId, w.parent.id), store.files(programId, head.artifact.id), store.files(programId, w.candidate.id));
      emit({ type: "merged", trajectoryId: w.trajectoryId, clean: result.conflicts.length === 0, conflicts: result.conflicts });
      if (result.conflicts.length) return { status: "missed", reason: "merge-conflict", detail: result.conflicts.join(", "), sound: w.verified };
      merged = store.putFiles(programId, result.files);
      if (merged.id === head.artifact.id) return { status: "missed", reason: "no-improvement", detail: "the head already contains these changes", sound: false };
    } else emit({ type: "merged", trajectoryId: w.trajectoryId, clean: true, conflicts: [] });

    const own = merged.id === w.candidate.id;
    if (own && w.verified) return this.tryAt(w, merged, w.metrics, epoch);
    const ladder = await gate.verifyLadder(merged, head.artifact, w.trajectoryId);
    if (ladder.pass) return this.tryAt(w, merged, ladder.metrics, epoch);
    if (ladder.cause === "stopped") return { status: "missed", reason: "stopped", sound: false };
    const failure = ladder.results.at(-1)!;
    const note = `failed rung ${ladder.rung} after merging onto the head${failure.note ? `: ${failure.note}` : ""}`;
    return { status: "missed", reason: "post-merge-failed", detail: `rung ${ladder.rung}`, sound: w.verified && !own, ...(ladder.cause === "failed" ? { lesson: { reason: "post-merge-failed", note, rung: ladder.rung } } : {}) };
  }

  private clears(score: number, reference: number, better: boolean): boolean {
    const { archive, spec } = this.deps;
    const margin = spec.minImprovement * Math.abs(reference);
    const [a, b] = better ? [score, reference] : [reference, score];
    return margin > 0 ? (spec.direction === "maximize" ? a - b > margin : b - a > margin) : archive.better(a, b);
  }

  /** Decides on fresh paired readings of the head and `artifact`, never on the scores recorded earlier under other load. */
  private async tryAt(w: Winner, artifact: ArtifactRef, metrics: Metrics, epoch: number, whole = false): Promise<Promoted | Miss> {
    const { archive, emit, runId } = this.deps;
    const own = artifact.id === w.candidate.id;
    const miss = (reason: PromotionRejection, detail: string, rest: Partial<Miss> = {}): Miss => ({ status: "missed", reason, detail, sound: w.verified, ...rest });
    let readings;
    try {
      readings = await this.pairedReadings(archive.head.artifact, artifact);
    } catch (err) {
      if (err instanceof RunAbortedError) return { status: "missed", reason: "stopped", sound: false };
      throw err;
    }
    if ("failed" in readings) {
      const failed = readings.failed === "candidate";
      return miss("post-merge-failed", `the ${readings.failed} failed rung 2 when measured again: ${readings.note}`, failed ? { sound: w.verified && !own, lesson: { reason: "post-merge-failed", note: `failed rung 2 when measured against the head: ${readings.note}`, rung: 2 } } : {});
    }
    const { candidate: score, head: headScore } = readings;
    const read = own ? { readings: { own: score, head: headScore } } : {};
    if (!this.clears(score, headScore, true)) {
      if (this.clears(score, headScore, false)) return miss("regression", `${score} vs ${headScore}`, { ...read, lesson: { reason: "regression", note: `scored ${score} against the head's ${headScore} once merged` } });
      return miss("no-improvement", `${score} is within the margin of the head's ${headScore}`, read);
    }
    try {
      const head = archive.promote(epoch, { artifact, score, over: headScore, metrics: Object.keys(metrics).length ? metrics : archive.head.metrics, island: w.island, parent: w.parent.id, runId, wave: w.wave });
      emit({ type: "promoted", trajectoryId: w.trajectoryId, epoch: head.epoch, score, previousScore: headScore, artifact: artifact.id, ...(whole ? { whole: true as const } : {}) });
      return { status: "promoted", epoch: head.epoch, score };
    } catch (err) {
      if (err instanceof StaleEpochError) return { status: "missed", reason: "stale-epoch", sound: false };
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
      // The dearest call of a wave can be over the cap while the workers' own calls are well under it, and the run can do without it.
      if (err instanceof SynthesisSkippedError || err instanceof SpendCapError) {
        emit({ type: "synthesis", trajectoryIds: ids, outcome: "skipped", detail: error.message });
        return { outcomes };
      }
      emit({ type: "synthesis", trajectoryIds: ids, outcome: "failed", detail: error.message.slice(0, 300) });
      return { outcomes, synthesisError: error };
    }
  }
}
