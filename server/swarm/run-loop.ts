import type { Coverage, FrontierHead, FrontierState, ProgramSpec, QueueItem, RunDetail, RunSettings, RunStopReason, RunSummary, SwarmEventInput, Trajectory, Wave, WaveStats } from "../../shared/swarm.js";
import { changedPaths, diffTrees, fingerprint } from "./change-set.js";
import type { ModelTier } from "../../shared/types.js";
import type { Clock } from "./clock.js";
import { CostBook, type ModelUse } from "./cost-book.js";
import { FrontierArchive } from "./frontier-archive.js";
import { type ModelCascade, ModelUnavailableError, SpendCapError } from "./model-cascade.js";
import { PromotionQueue, type Winner } from "./promotion-queue.js";
import type { ProgramPaths, ProgramStore } from "./program-store.js";
import type { SandboxRunner } from "./sandbox.js";
import { type Leased, SwarmScheduler } from "./scheduler.js";
import { Semaphore } from "./semaphore.js";
import { TabuMemory } from "./tabu-memory.js";
import { WorkerTries } from "./tries.js";
import { VerifierGate } from "./verifier-gate.js";
import type { Auditor, Synthesizer, WorkerDriver } from "./workers.js";

export interface RunEnv {
  runId: string;
  programId: string;
  spec: ProgramSpec;
  settings: RunSettings;
  paths: ProgramPaths;
  store: ProgramStore;
  clock: Clock;
  cascade: ModelCascade;
  worker: WorkerDriver;
  synthesizer?: Synthesizer;
  /** Present when the engine can review changes. The gate uses it only for programs that opt in. */
  auditor?: Auditor;
  sandboxes: SandboxRunner;
  jailCli: string;
  /** The argv[0] verifier commands carry, so the guardian can reap them if Kestrel dies. */
  processTag?: string;
  /** How long a worker may keep running after its signal aborts before the engine stops waiting for it. */
  workerGraceMs?: number;
  spendUsd: () => number;
  /** What the model calls made for one trajectory came to. */
  useOf: (trajectoryId: string) => ModelUse;
  rng: () => number;
  emit: (event: SwarmEventInput) => void;
  /** Persists the run record. */
  save: (detail: RunDetail) => void;
}

type Status<S extends Trajectory["status"]> = Extract<Trajectory, { status: S }>;

/** What a candidate can be once it has passed every rung. */
const PASSED: ReadonlyArray<Trajectory["status"]> = ["passed", "queued", "promoted", "rejected"];

/** One run of a program's swarm loop: wave after wave until a stop reason. */
export class RunExecution {
  readonly done: Promise<RunSummary>;
  private readonly startedAt: number;
  private readonly stopCtl = new AbortController();
  private stopRequested = false;
  private requestedReason: RunStopReason = "stopped-by-owner";
  /** Set once no further model call can be made, with why. The wave in flight settles and the run ends. */
  private halt?: { reason: RunStopReason; detail?: string };
  private stopReason?: RunStopReason;
  private stopDetail?: string;
  private endedAt?: number;
  private wavesRun = 0;
  private promotions = 0;
  private stagnant = 0;
  private startEpoch = 0;
  private startScore = 0;
  private waves: Array<Omit<Wave, "trajectories">> = [];
  private archive!: FrontierArchive;
  private scheduler!: SwarmScheduler;
  private queue!: PromotionQueue;
  private gate!: VerifierGate;
  private tabu!: TabuMemory;
  private pendingAttempts = new Set<Promise<void>>();
  private readonly costs: CostBook;

  constructor(private readonly env: RunEnv) {
    this.startedAt = env.clock.now();
    this.costs = new CostBook(env.useOf);
    this.done = this.execute();
  }

  /** Aborts workers and ends the run after the verification already in flight settles. */
  stop(reason: RunStopReason = "stopped-by-owner"): void {
    this.stopRequested = true;
    this.requestedReason = reason;
    this.stopCtl.abort(new Error("stopped by the owner"));
    this.scheduler?.shutdown("stopped by the owner");
  }

  get running(): boolean {
    return this.stopReason === undefined;
  }

  summary(): RunSummary {
    const head: FrontierHead | undefined = this.archive?.head;
    return {
      id: this.env.runId,
      programId: this.env.programId,
      status: this.stopReason ? "stopped" : "running",
      ...(this.stopReason ? { stopReason: this.stopReason } : {}),
      ...(this.stopDetail ? { stopDetail: this.stopDetail } : {}),
      startedAt: this.startedAt,
      ...(this.endedAt ? { endedAt: this.endedAt } : {}),
      wavesRun: this.wavesRun,
      wavesPlanned: this.env.settings.waves,
      startEpoch: this.startEpoch,
      epoch: this.archive?.epoch ?? this.startEpoch,
      startScore: this.startScore,
      bestScore: head?.score ?? this.startScore,
      promotions: this.promotions,
      spendUsd: this.env.spendUsd(),
      cost: this.costs.total(this.scheduler?.all() ?? []),
      coverage: this.coverage(),
    };
  }

  private coverage(): Coverage {
    const tried = new Set<string>();
    const verified = new Set<string>();
    for (const t of this.scheduler?.all() ?? []) {
      if (!("results" in t) || !t.results.length || !t.candidate) continue;
      tried.add(t.candidate.id);
      if (PASSED.includes(t.status)) verified.add(t.candidate.id);
    }
    const niches = this.archive?.nicheFill();
    return { tried: tried.size, verified: verified.size, ...(niches ? { niches } : {}) };
  }

  detail(): RunDetail {
    const byWave = new Map<number, Trajectory[]>();
    for (const t of this.scheduler?.all() ?? []) byWave.set(t.wave, [...(byWave.get(t.wave) ?? []), t]);
    const queue: QueueItem[] = this.queue ? [...this.queue.items] : [];
    return {
      ...this.summary(),
      settings: this.env.settings,
      exploreTier: this.env.cascade.exploreTier(this.env.runId),
      waves: this.waves.map((w) => ({ ...w, trajectories: (byWave.get(w.wave) ?? []).map((t) => ({ ...t, cost: this.costs.of(t.id) })) })),
      queue,
      tabu: this.tabu?.list() ?? [],
      evaluations: this.gate ? [...this.gate.evaluations] : [0, 0, 0],
    };
  }

  private async execute(): Promise<RunSummary> {
    const { env } = this;
    try {
      await this.prepare();
      env.emit({ type: "run-started", programId: env.programId, settings: env.settings, epoch: this.archive.epoch, artifact: this.archive.head.artifact.id });
      env.save(this.detail());
      if (this.targetReached()) return this.finish("target-reached");
      for (let wave = 1; wave <= env.settings.waves; wave++) {
        if (this.stopRequested) return this.finish(this.requestedReason);
        await this.runWave(wave);
        if (this.stopRequested) return this.finish(this.requestedReason);
        if (this.halt) return this.finish(this.halt.reason, this.halt.detail);
        if (this.targetReached()) return this.finish("target-reached");
        if (env.settings.stopAfterStagnantWaves > 0 && this.stagnant >= env.settings.stopAfterStagnantWaves) return this.finish("stagnated");
      }
      return this.finish("waves-done");
    } catch (err) {
      // A stop that lands while the run is still preparing aborts the first measurement; that is a stop, not a failure.
      if (this.stopRequested) return this.finish(this.requestedReason);
      return this.finish("error", err instanceof Error ? err.message : String(err));
    }
  }

  private noteModelError(err: unknown): void {
    if (err instanceof SpendCapError) this.halt ??= { reason: "spend-cap" };
    else if (err instanceof ModelUnavailableError) this.halt ??= { reason: "model-unavailable", detail: err.message };
  }

  private finish(reason: RunStopReason, detail?: string): RunSummary {
    this.stopCtl.abort(new Error(reason));
    this.scheduler?.shutdown(reason);
    this.stopReason = reason;
    this.stopDetail = detail;
    this.endedAt = this.env.clock.now();
    this.env.emit({ type: "run-stopped", reason, ...(detail ? { detail } : {}) });
    this.env.save(this.detail());
    return this.summary();
  }

  private targetReached(): boolean {
    const target = this.env.spec.target;
    return target !== undefined && !this.archive.better(target, this.archive.head.score);
  }

  private async prepare(): Promise<void> {
    const { env } = this;
    const { spec, settings, store, programId, paths } = env;
    this.tabu = new TabuMemory({ direction: spec.direction, ttlWaves: settings.tabuTtlWaves, maxEntries: settings.tabuMaxEntries });
    this.gate = new VerifierGate({
      runId: env.runId,
      programId,
      store,
      paths,
      spec,
      eta: settings.eta,
      concurrency: settings.concurrency,
      jailCli: env.jailCli,
      denyPaths: env.sandboxes.denyPaths,
      jail: env.sandboxes.jail,
      emit: env.emit,
      auditor: env.auditor,
      signal: this.stopCtl.signal,
      processTag: env.processTag,
      onModelError: (err) => this.noteModelError(err),
    });
    const cfg = { direction: spec.direction, islands: spec.islands, slotsPerIsland: spec.slotsPerIsland, niches: spec.niches };
    const persist = (s: FrontierState) => store.writeFrontier(programId, s);
    const existing = store.readFrontier(programId);
    if (existing) {
      this.archive = FrontierArchive.restore(cfg, existing, persist);
      const rung0 = await this.gate.measure(0, existing.head.artifact);
      if (rung0.pass) this.gate.noteRung0(rung0.score);
    } else {
      const seed = store.meta(programId).seed;
      const ladder = await this.gate.verifyLadder(seed);
      if (!ladder.pass) throw new Error(`the seed artifact fails rung ${ladder.rung}: ${ladder.results.at(-1)?.note ?? "no detail"}`);
      this.archive = FrontierArchive.seed(cfg, { artifact: seed, score: ladder.score, metrics: ladder.metrics }, persist);
    }
    this.startEpoch = this.archive.epoch;
    this.startScore = this.archive.head.score;
    this.scheduler = new SwarmScheduler({
      clock: env.clock,
      archive: this.archive,
      tabu: this.tabu,
      store,
      programId,
      spec,
      islands: spec.islands,
      explorers: env.cascade.explorersOf(env.runId),
      leaseMs: settings.leaseMs,
      maxAttempts: settings.maxAttempts,
      rng: env.rng,
      emit: env.emit,
      onRegrant: (t) => this.attempt(t),
    });
    this.queue = new PromotionQueue({ runId: env.runId, programId, spec, store, archive: this.archive, gate: this.gate, tabu: this.tabu, synthesizer: env.synthesizer, emit: env.emit, signal: this.stopCtl.signal });
  }

  private attempt(t: Leased): void {
    const p: Promise<void> = this.runAttempt(t).finally(() => this.pendingAttempts.delete(p));
    this.pendingAttempts.add(p);
  }

  private async runAttempt(t: Leased): Promise<void> {
    const { env, scheduler } = this;
    const token = t.lease.token;
    const signal = scheduler.signal(t.id);
    const started = env.clock.now();
    let box: ReturnType<SandboxRunner["create"]> | undefined;
    try {
      const parentFiles = env.store.files(env.programId, t.parent.id);
      box = env.sandboxes.create(parentFiles);
      const handoff = scheduler.handoff(t);
      this.costs.add(t.id, { handoffBytes: handoff.files.reduce((sum, f) => sum + (f.text === undefined ? 0 : f.bytes), 0) });
      const renew = () => scheduler.renew(t.id, token) !== null;
      const tries = new WorkerTries({
        gate: this.gate,
        box,
        parent: t.parent,
        parentFiles,
        protectedPaths: env.spec.protectedPaths,
        signal,
        renew,
        leaseMs: env.settings.leaseMs,
        onCheck: (r) => {
          this.costs.add(t.id, { checks: 1 });
          env.emit({ type: "self-check", trajectoryId: t.id, ...r });
        },
        onProbe: () => this.costs.add(t.id, { probes: 1 }),
      });
      await Promise.race([
        env.worker.run({ runId: env.runId, handoff, sandbox: box, tries, signal, renew }),
        this.hungWorker(signal),
      ]);
      if (signal.aborted) throw new Error(String(signal.reason?.message ?? "the lease was lost"));
      const files = box.snapshot();
      const changes = diffTrees(parentFiles, files);
      const candidate = env.store.putFiles(env.programId, files);
      scheduler.submit(t.id, token, candidate, changedPaths(changes), fingerprint(changes));
    } catch (err) {
      this.noteModelError(err);
      scheduler.fail(t.id, token, err instanceof Error ? err.message : String(err));
    } finally {
      this.costs.add(t.id, { workMs: env.clock.now() - started });
      box?.dispose();
    }
  }

  /** Rejects a while after `signal` aborts, so a worker that ignores its abort cannot hold the wave, the lock on the program or the stop request. */
  private hungWorker(signal: AbortSignal): Promise<never> {
    const grace = this.env.workerGraceMs ?? 15_000;
    return new Promise<never>((_, reject) => {
      const arm = () => void setTimeout(() => reject(new Error(`the worker ignored its abort for ${grace} ms and was given up on`)), grace).unref();
      if (signal.aborted) arm();
      else signal.addEventListener("abort", arm, { once: true });
    });
  }

  private async runWave(wave: number): Promise<void> {
    const { env, scheduler, gate, tabu } = this;
    const { runId, settings } = env;
    tabu.beginWave(wave);
    gate.beginWave();
    const exploreTier: ModelTier = env.cascade.exploreTier(runId);
    const startedAt = env.clock.now();
    this.waves.push({ wave, startedAt, exploreTier });
    env.emit({ type: "wave-started", wave, size: settings.waveSize, exploreTier });
    const before = [...gate.evaluations];
    const slots = new Semaphore(settings.concurrency);
    const verifying: Array<Promise<Winner | null>> = [];
    await Promise.all(
      Array.from({ length: settings.waveSize }, (_, index) =>
        slots.run(async () => {
          if (this.stopRequested || this.halt) return;
          const t = scheduler.claim(runId, wave, index);
          this.costs.add(t.id, { queueMs: env.clock.now() - startedAt });
          this.attempt(t);
          const settled = await scheduler.whenSettled(t.id);
          if (settled.status === "submitted") verifying.push(this.verify(settled, wave).catch((err) => this.verifyBroke(settled, err)));
        }),
      ),
    );
    await Promise.all(this.pendingAttempts);
    await gate.endWave();
    const winners = (await Promise.all(verifying)).filter((w): w is Winner => w !== null);
    for (const w of winners) {
      const t = scheduler.get(w.trajectoryId) as Status<"passed">;
      scheduler.move(t.id, { ...scheduler.base(t), status: "queued", candidate: t.candidate, changedPaths: t.changedPaths, fingerprint: t.fingerprint, score: t.score, metrics: t.metrics, results: t.results });
    }
    const { outcomes, synthesisError } = await this.queue.settleWave(winners, wave);
    this.noteModelError(synthesisError);
    let promotedThisWave = 0;
    for (const [id, o] of outcomes) {
      this.costs.add(id, { promoteMs: o.ms });
      const t = scheduler.get(id) as Status<"queued"> | undefined;
      if (o.status === "promoted") promotedThisWave++;
      if (!t) continue;
      scheduler.move(id, o.status === "promoted" ? { ...scheduler.base(t), status: "promoted", candidate: t.candidate, epoch: o.epoch, score: o.score, results: t.results } : { ...scheduler.base(t), status: "rejected", candidate: t.candidate, reason: o.reason, ...(o.kept ? { kept: true as const } : {}), score: t.score, results: t.results });
    }
    await this.queue.maintain(wave, settings.migrateEvery, settings.cullEvery);
    this.promotions += promotedThisWave;
    this.stagnant = promotedThisWave > 0 ? 0 : this.stagnant + 1;
    env.cascade.onWaveEnd(runId, wave, promotedThisWave > 0);
    this.wavesRun = wave;
    const stats = this.waveStats(wave, before);
    const rec = this.waves.find((w) => w.wave === wave)!;
    rec.endedAt = env.clock.now();
    rec.stats = stats;
    env.emit({ type: "wave-ended", wave, stats });
    env.save(this.detail());
  }

  private waveStats(wave: number, before: number[]): WaveStats {
    const ts = this.scheduler.all().filter((t) => t.wave === wave);
    const count = (...s: Array<Trajectory["status"]>) => ts.filter((t) => s.includes(t.status)).length;
    const evals = this.gate.evaluations;
    return {
      size: this.env.settings.waveSize,
      submitted: ts.filter((t) => "candidate" in t && t.candidate !== null).length,
      pruned: count("pruned"),
      passed: count("passed", "queued", "promoted", "rejected"),
      promoted: count("promoted"),
      rejected: count("rejected"),
      kept: ts.filter((t) => t.status === "rejected" && t.kept).length,
      failed: count("failed"),
      abandoned: count("abandoned"),
      evaluations: [evals[0] - before[0], evals[1] - before[1], evals[2] - before[2]],
      epoch: this.archive.epoch,
      bestScore: this.archive.head.score,
      spendUsd: this.env.spendUsd(),
      cost: this.costs.total(ts),
      coverage: this.coverage(),
    };
  }

  /** A verification that threw becomes a pruned trajectory, so one failed check can never take the run or the bridge down with it. */
  private verifyBroke(t: Status<"submitted">, err: unknown): null {
    this.noteModelError(err);
    console.error(`[swarm] verifying ${t.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    try {
      this.scheduler.move(t.id, { ...this.scheduler.base(t), status: "pruned", candidate: t.candidate, reason: "verifier-error", rung: null, results: [] });
      this.env.emit({ type: "rung-pruned", trajectoryId: t.id, rung: null, reason: "verifier-error" });
    } catch (moveErr) {
      console.error(`[swarm] ${moveErr instanceof Error ? moveErr.message : String(moveErr)}`);
    }
    return null;
  }

  private async verify(t: Status<"submitted">, wave: number): Promise<Winner | null> {
    const { scheduler, tabu, gate } = this;
    const prune = (reason: "duplicate" | "no-change") => {
      scheduler.move(t.id, { ...scheduler.base(t), status: "pruned", candidate: t.candidate, reason, rung: null, results: [] });
      this.env.emit({ type: "rung-pruned", trajectoryId: t.id, rung: null, reason });
      return null;
    };
    if (!t.changedPaths.length) return prune("no-change");
    if (!tabu.claim(t.fingerprint)) return prune("duplicate");
    const submittedAt = Date.now();
    const outcome = await gate.evaluate(
      { trajectoryId: t.id, island: t.island, parent: t.parent, artifact: t.candidate, changedPaths: t.changedPaths, fingerprint: t.fingerprint },
      {
        tabu,
        onRung: (rung, results) => scheduler.move(t.id, { ...scheduler.base(t), status: "verifying", candidate: t.candidate, changedPaths: t.changedPaths, fingerprint: t.fingerprint, rung, results: [...results] }),
      },
    );
    const verifyMs = outcome.results.reduce((sum, r) => sum + r.ms, 0);
    this.costs.add(t.id, { verifyMs, verifyWaitMs: Date.now() - submittedAt - verifyMs });
    if (outcome.kind === "pruned") {
      if (outcome.reason === "rung-failed") tabu.add(t.fingerprint, "rung-failed", t.changedPaths, `failed rung ${outcome.rung}: ${outcome.results.at(-1)?.note ?? "no detail"}`, outcome.rung ?? undefined);
      scheduler.move(t.id, { ...scheduler.base(t), status: "pruned", candidate: t.candidate, reason: outcome.reason, rung: outcome.rung, results: outcome.results });
      return null;
    }
    scheduler.move(t.id, { ...scheduler.base(t), status: "passed", candidate: t.candidate, changedPaths: t.changedPaths, fingerprint: t.fingerprint, score: outcome.score, metrics: outcome.metrics, results: outcome.results });
    return { trajectoryId: t.id, wave, island: t.island, parent: t.parent, candidate: t.candidate, score: outcome.score, metrics: outcome.metrics, changedPaths: t.changedPaths, fingerprint: t.fingerprint, verified: true, kind: "winner" };
  }
}
