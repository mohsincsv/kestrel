import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactRef, Direction, Metrics, ProgramSpec, PruneReason, Rung, RungResult, SwarmEventInput } from "../../shared/swarm.js";
import { diffTrees, isProtected } from "./change-set.js";
import { isBetter } from "./frontier-archive.js";
import { detectJail, type JailKind, toolchainDirs, workPrefix } from "./jail-cli.js";
import { SpendCapError } from "./model-cascade.js";
import { execLimited, removeTree, trustedEnv } from "./sandbox.js";
import { type FileMap, type ProgramPaths, ProgramStore, writeTree } from "./program-store.js";
import { Semaphore } from "./semaphore.js";
import type { TabuMemory } from "./tabu-memory.js";
import type { Auditor } from "./workers.js";

/** Thrown inside the gate when the run is stopping, so a rung in flight ends instead of finishing. */
export class RunAbortedError extends Error {
  constructor() {
    super("the run was stopped");
  }
}

export interface GateDeps {
  runId?: string;
  programId: string;
  store: ProgramStore;
  paths: ProgramPaths;
  spec: ProgramSpec;
  eta: number;
  /** Rung commands running at once, across all candidates. */
  concurrency: number;
  /** The jail-cli.ts that trusted rung scripts call to run candidate code without the holdout in reach. */
  jailCli: string;
  denyPaths: string[];
  /** The jail rung commands use to run candidate code. Defaults to the one this machine has. */
  jail?: JailKind;
  emit: (event: SwarmEventInput) => void;
  /** Reviews a candidate's change set after the top rung passes. Used only when the program opts in. */
  auditor?: Auditor;
  /** Aborts the rung commands in flight and ends the ladder. */
  signal?: AbortSignal;
  /** The argv[0] rung commands carry, so the guardian can reap them if Kestrel dies. */
  processTag?: string;
  /** Called when a model call the gate made was refused by a spend cap. */
  onSpendCap?: (err: SpendCapError) => void;
}

export interface Candidate {
  trajectoryId: string;
  /** The island it is ranked on. Island 0 when unset. */
  island?: number;
  /** What the candidate was made from. The audit reviews the difference. */
  parent: ArtifactRef;
  artifact: ArtifactRef;
  changedPaths: string[];
  fingerprint: string;
}

export interface EvaluateContext {
  tabu?: TabuMemory;
  onRung?: (rung: Rung, results: RungResult[]) => void;
}

export type GateOutcome =
  | { kind: "pruned"; reason: PruneReason; rung: Rung | null; results: RungResult[] }
  | { kind: "passed"; score: number; metrics: Metrics; results: RungResult[] };

export type LadderOutcome =
  | { pass: true; score: number; metrics: Metrics; results: RungResult[] }
  /** `cause` is `failed` when the candidate failed a rung, `stopped` when the run ended first, `verifier-error` when the check itself could not run. */
  | { pass: false; rung: Rung; results: RungResult[]; cause: "failed" | "stopped" | "verifier-error" };

/** One rung's record of the scores it has seen, which decides who moves up. */
class Ladder {
  private entries: Array<{ id: string; score: number; order: number }> = [];
  private waiting = new Map<string, (up: boolean) => void>();
  private closed = false;

  constructor(
    private readonly direction: Direction,
    private readonly eta: number,
    private readonly onResolve: () => void,
  ) {}

  /** Resolves true when the candidate ranks in the top max(1, floor(n / eta)) of what this rung has seen, false when the wave ends first. */
  add(id: string, score: number): Promise<boolean> {
    if (this.closed) {
      this.onResolve();
      return Promise.resolve(false);
    }
    this.entries.push({ id, score, order: this.entries.length });
    const decision = new Promise<boolean>((resolve) => this.waiting.set(id, resolve));
    this.release();
    return decision;
  }

  private release(): void {
    const ranked = [...this.entries].sort((a, b) => (a.score === b.score ? a.order - b.order : isBetter(this.direction, a.score, b.score) ? -1 : 1));
    const keep = Math.max(1, Math.floor(ranked.length / this.eta));
    for (const e of ranked.slice(0, keep)) {
      const resolve = this.waiting.get(e.id);
      if (resolve) {
        this.waiting.delete(e.id);
        this.onResolve();
        resolve(true);
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const resolve of this.waiting.values()) {
      this.onResolve();
      resolve(false);
    }
    this.waiting.clear();
  }
}

function parseResult(stdout: string): { pass: boolean; score?: number; metrics?: Metrics; note?: string } | null {
  const line = stdout.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{")).at(-1);
  if (!line) return null;
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    if (typeof raw.pass !== "boolean") return null;
    const metrics: Metrics = {};
    if (raw.metrics && typeof raw.metrics === "object") for (const [k, v] of Object.entries(raw.metrics)) if (typeof v === "number" && Number.isFinite(v)) metrics[k] = v;
    return {
      pass: raw.pass,
      ...(typeof raw.score === "number" && Number.isFinite(raw.score) ? { score: raw.score } : {}),
      ...(Object.keys(metrics).length ? { metrics } : {}),
      ...(typeof raw.note === "string" ? { note: raw.note.slice(0, 500) } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The verifier ladder: rung 0 smoke, rung 1 deterministic tests and invariants, rung 2 full benchmark and audit. A candidate is
 * checked on a frozen copy of its artifact, never the worker's root, and climbs with asynchronous successive halving.
 */
export class VerifierGate {
  /** Rung runs made by `evaluate`, indexed by rung. */
  readonly evaluations: [number, number, number] = [0, 0, 0];
  /** Rung runs made by `verifyLadder`, the post-merge re-checks. */
  readonly reverifications: [number, number, number] = [0, 0, 0];
  private readonly slots: Semaphore;
  /** The wave's ladders by island, or null between waves. A candidate is ranked against its own island only, so a line that trails the head is not cut for trailing it. */
  private ladders: Map<number, [Ladder, Ladder]> | null = null;
  /** Candidates running a rung or about to; a candidate parked on a ladder is not counted. */
  private running = 0;
  private idleWaiters: Array<() => void> = [];
  private best0: number | null = null;
  /** Rung 0 results of the artifacts workers started from, which every self-check is read against. */
  private readonly parents0 = new Map<string, Promise<RungResult>>();

  constructor(private readonly deps: GateDeps) {
    this.slots = new Semaphore(deps.concurrency);
    deps.signal?.addEventListener("abort", () => this.closeLadders(), { once: true });
  }

  /** The best rung 0 score seen so far on this run: the bar a tabu change's rung 0 score must beat. Same units, unlike the head's top rung score. */
  get bestRung0(): number | null {
    return this.best0;
  }

  noteRung0(score: number | undefined): void {
    if (score !== undefined && (this.best0 === null || isBetter(this.deps.spec.direction, score, this.best0))) this.best0 = score;
  }

  private closeLadders(): void {
    for (const pair of this.ladders?.values() ?? []) for (const l of pair) l.close();
  }

  beginWave(): void {
    this.closeLadders();
    this.ladders = new Map();
  }

  private laddersOf(island: number): [Ladder, Ladder] {
    if (!this.ladders) throw new Error("evaluate needs beginWave first");
    let pair = this.ladders.get(island);
    if (!pair) {
      const ladder = () => new Ladder(this.deps.spec.direction, this.deps.eta, () => void this.running++);
      pair = [ladder(), ladder()];
      if (this.deps.signal?.aborted) for (const l of pair) l.close();
      this.ladders.set(island, pair);
    }
    return pair;
  }

  private settle(): void {
    if (--this.running > 0) return;
    for (const wake of this.idleWaiters.splice(0)) wake();
  }

  /** Waits until every candidate has finished or is parked, then prunes the parked ones: nobody can climb once the wave is over. */
  async endWave(): Promise<void> {
    while (this.running > 0) await new Promise<void>((wake) => this.idleWaiters.push(wake));
    this.closeLadders();
    this.ladders = null;
  }

  /** Runs `job` in one of the slots rung commands take. */
  withSlot<T>(job: () => Promise<T>): Promise<T> {
    return this.slots.run(job);
  }

  /**
   * Rung 0 for a worker trying its own copy: files that are not an artifact yet, or the artifact it started from, which is run
   * once and remembered. The holdout is swapped for an empty folder, because the worker hears the result. It ranks nothing.
   */
  async tryRung0(source: FileMap | ArtifactRef, signal: AbortSignal): Promise<RungResult> {
    if (source instanceof Map) return this.runRung(0, source, { signal, hideHoldout: true });
    let known = this.parents0.get(source.id);
    if (!known) {
      // Shared between workers, so one worker losing its lease must not end it for the others.
      known = this.runRung(0, source, { hideHoldout: true });
      this.parents0.set(source.id, known);
      known.catch(() => this.parents0.delete(source.id));
    }
    return known;
  }

  private async runRung(rung: Rung, source: ArtifactRef | FileMap, opts: { signal?: AbortSignal; hideHoldout?: boolean } = {}): Promise<RungResult> {
    return this.slots.run(async () => {
      const { store, paths, spec, programId } = this.deps;
      const signals = [this.deps.signal, opts.signal].filter((s): s is AbortSignal => s !== undefined);
      const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
      if (signal?.aborted) throw new RunAbortedError();
      const work = realpathSync(mkdtempSync(join(tmpdir(), workPrefix("verify"))));
      const started = Date.now();
      try {
        const dirs = { candidate: join(work, "candidate"), home: join(work, "home"), tmp: join(work, "tmp"), cwd: join(work, "cwd") };
        for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (source instanceof Map) writeTree(dirs.candidate, source);
        else store.materialize(programId, source.id, dirs.candidate);
        const holdout = opts.hideHoldout ? join(work, "no-holdout") : paths.holdout;
        if (opts.hideHoldout) mkdirSync(holdout);
        const subst: Record<string, string> = { "{node}": process.execPath, "{candidate}": dirs.candidate, "{verifier}": paths.verifier, "{holdout}": holdout };
        const argv = spec.rungs[rung].command.map((a) => a.replace(/\{(node|candidate|verifier|holdout)\}/g, (m) => subst[m]));
        const env = trustedEnv(dirs, {
          KESTREL_CANDIDATE: dirs.candidate,
          KESTREL_VERIFIER: paths.verifier,
          KESTREL_HOLDOUT: holdout,
          KESTREL_RUNG: String(rung),
          KESTREL_NODE: process.execPath,
          KESTREL_JAIL: this.deps.jailCli,
          KESTREL_JAIL_SPEC: JSON.stringify({ kind: this.deps.jail ?? detectJail(), deny: this.deps.denyPaths, allowRead: toolchainDirs(), ...(this.deps.processTag ? { tag: this.deps.processTag } : {}) }),
        });
        const out = await execLimited(argv, dirs.cwd, env, spec.rungs[rung].timeoutMs, null, { signal, argv0: this.deps.processTag });
        if (out.aborted) throw new RunAbortedError();
        const parsed = out.timedOut ? null : parseResult(out.stdout);
        if (parsed) return { rung, ms: Date.now() - started, ...parsed, pass: parsed.pass && out.code === 0, ...(out.code === 0 ? {} : { note: `exited with ${out.code ?? out.signal}: ${out.stderr.trim().slice(-300)}` }) };
        const why = out.timedOut ? `timed out after ${spec.rungs[rung].timeoutMs} ms` : out.code !== 0 ? `exited with ${out.code ?? out.signal}: ${out.stderr.trim().slice(-300)}` : "printed no result line";
        return { rung, pass: false, note: why, ms: Date.now() - started };
      } finally {
        removeTree(work);
      }
    });
  }

  /** One rung on one artifact, plus the audit when this is the top rung of a program that has one. `base` is what the artifact would replace. */
  private async checkRung(rung: Rung, artifact: ArtifactRef, base: ArtifactRef | undefined, trajectoryId: string): Promise<RungResult> {
    const r = await this.runRung(rung, artifact);
    const { auditor, spec, store, programId, runId, signal } = this.deps;
    if (rung !== 2 || !r.pass || !spec.audit || !auditor || !base) return r;
    if (signal?.aborted) throw new RunAbortedError();
    const changes = diffTrees(store.files(programId, base.id), store.files(programId, artifact.id));
    const verdict = await auditor.audit({ runId: runId ?? "", trajectoryId, objective: spec.objective, protectedPaths: spec.protectedPaths, changes, maxBytes: spec.audit.maxBytes, signal });
    if (signal?.aborted) throw new RunAbortedError();
    this.deps.emit({ type: "audit", trajectoryId, pass: verdict.pass, reason: verdict.reason });
    return verdict.pass ? { ...r, audit: verdict } : { ...r, pass: false, audit: verdict, note: `audit failed: ${verdict.reason}` };
  }

  private broke(rung: Rung, err: unknown): RungResult {
    if (err instanceof SpendCapError) this.deps.onSpendCap?.(err);
    return { rung, pass: false, note: `the verifier could not run: ${err instanceof Error ? err.message : String(err)}`, ms: 0 };
  }

  /** Runs one rung on `artifact` outside any wave, for the baselines the run compares candidates against. */
  async measure(rung: Rung, artifact: ArtifactRef): Promise<RungResult> {
    this.reverifications[rung]++;
    try {
      return await this.runRung(rung, artifact);
    } catch (err) {
      if (err instanceof RunAbortedError) throw err;
      return this.broke(rung, err);
    }
  }

  evaluate(c: Candidate, ctx: EvaluateContext = {}): Promise<GateOutcome> {
    this.running++;
    return this.climb(c, ctx).finally(() => this.settle());
  }

  private async climb(c: Candidate, ctx: EvaluateContext): Promise<GateOutcome> {
    const { emit, spec } = this.deps;
    const id = c.trajectoryId;
    if (c.changedPaths.some((p) => isProtected(p, spec.protectedPaths))) {
      emit({ type: "submission-rejected", trajectoryId: id, reason: "verifier-tamper" });
      return { kind: "pruned", reason: "verifier-tamper", rung: null, results: [] };
    }
    const ladders = this.laddersOf(c.island ?? 0);
    const tabuHit = ctx.tabu?.check(c.fingerprint).verdict === "tabu";
    const { signal } = this.deps;
    const results: RungResult[] = [];
    const prune = (reason: PruneReason, rung: Rung): GateOutcome => {
      emit({ type: "rung-pruned", trajectoryId: id, rung, reason });
      return { kind: "pruned", reason, rung, results };
    };
    for (const rung of [0, 1, 2] as const) {
      ctx.onRung?.(rung, results);
      this.evaluations[rung]++;
      let r: RungResult;
      try {
        r = await this.checkRung(rung, c.artifact, c.parent, id);
      } catch (err) {
        if (err instanceof RunAbortedError) return prune("stopped", rung);
        results.push(this.broke(rung, err));
        return prune("verifier-error", rung);
      }
      results.push(r);
      if (!r.pass) {
        emit({ type: "rung-failed", trajectoryId: id, rung, note: r.note });
        return { kind: "pruned", reason: "rung-failed", rung, results };
      }
      emit({ type: "rung-passed", trajectoryId: id, rung, ...(r.score === undefined ? {} : { score: r.score }) });
      if (rung === 0) {
        if (tabuHit) {
          const verdict = ctx.tabu!.check(c.fingerprint, r.score, this.best0 ?? undefined);
          if (verdict.verdict !== "aspiration") return prune("tabu", 0);
          emit({ type: "aspiration", trajectoryId: id, score: r.score! });
        }
        this.noteRung0(r.score);
      }
      if (rung !== 2) {
        const parked = ladders[rung].add(id, r.score ?? 0);
        this.settle();
        const up = await parked;
        if (!up) return prune(signal?.aborted ? "stopped" : "asha-halved", rung);
      }
    }
    return this.passed(results, "rung 2 gave no score", id);
  }

  private passed(results: RungResult[], noScore: string, id: string): GateOutcome {
    const top = results[2];
    if (top.score === undefined) {
      this.deps.emit({ type: "rung-failed", trajectoryId: id, rung: 2, note: noScore });
      return { kind: "pruned", reason: "rung-failed", rung: 2, results: results.map((r) => (r === top ? { ...r, pass: false, note: noScore } : r)) };
    }
    return { kind: "passed", score: top.score, metrics: Object.assign({}, ...results.map((r) => r.metrics ?? {})), results };
  }

  /**
   * The whole ladder on one artifact, rung by rung with no halving: how the promotion queue re-checks a merged result. `base` is the
   * artifact it would replace, which the audit reviews it against.
   */
  async verifyLadder(artifact: ArtifactRef, base?: ArtifactRef, label = "post-merge"): Promise<LadderOutcome> {
    const results: RungResult[] = [];
    for (const rung of [0, 1, 2] as const) {
      this.reverifications[rung]++;
      let r: RungResult;
      try {
        r = await this.checkRung(rung, artifact, base, label);
      } catch (err) {
        if (err instanceof RunAbortedError) return { pass: false, rung, results, cause: "stopped" };
        results.push(this.broke(rung, err));
        return { pass: false, rung, results, cause: "verifier-error" };
      }
      results.push(r);
      if (!r.pass) return { pass: false, rung, results, cause: "failed" };
      if (rung === 0) this.noteRung0(r.score);
    }
    const top = results[2];
    if (top.score === undefined) return { pass: false, rung: 2, results: results.map((r) => (r === top ? { ...r, pass: false, note: "rung 2 gave no score" } : r)), cause: "failed" };
    return { pass: true, score: top.score, metrics: Object.assign({}, ...results.map((r) => r.metrics ?? {})), results };
  }
}
