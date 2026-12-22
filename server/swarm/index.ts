import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ArtifactRef, type CascadeConfig, type CascadeView, CLAUDE_CODE, CLAUDE_TIERS, type Ending, type FileChange, type FrontierState, type ModelRef, type ProgramDetail, type PromotionProof, type RunReport, type ScorePoint, type ProgramSpec, type ProgramSummary, type RunDetail, type RunStopReason, type RunSummary, type SpendSummary, type SwarmEvent, type SwarmEventInput, type SwarmSettings, type Trajectory } from "../../shared/swarm.js";
import type { ModelTier } from "../../shared/types.js";
import { diffTrees } from "./change-set.js";
import { type Clock, SystemClock } from "./clock.js";
import { relativeGain } from "./frontier-archive.js";
import { acquireEngineLock } from "./instance-lock.js";
import { detectJail, type JailKind } from "./jail-cli.js";
import { type CascadeDeps, CascadeConfigStore, type ModelClient, ModelCascade, modelName, parseCascadeConfig, SpendLedger } from "./model-cascade.js";
import { CorruptStateError, type FileMap, InvalidTreeError, isProgramId, type ProgramMeta, ProgramStore } from "./program-store.js";
import { RunExecution } from "./run-loop.js";
import { killAllChildren, SandboxRunner, sweepStaleWork } from "./sandbox.js";
import { SwarmSettingsStore } from "./settings.js";
import { resolveSettings, SpecError } from "./spec.js";
import type { Auditor, Synthesizer, WorkerDriver } from "./workers.js";

export class NotFoundError extends Error {}
export class ConflictError extends Error {}
/** The caller sent something the engine refuses. The message says what to fix. */
export class BadRequestError extends Error {}

export interface SwarmDeps {
  /** Kestrel's home: programs live in `<home>/programs`, the ledger and cascade rules in `<home>/swarm`. */
  home: string;
  modelClient: ModelClient;
  /** The patch worker, which programs use unless their program.json asks for `"worker": "agent"`. */
  worker: (cascade: ModelCascade) => WorkerDriver;
  /** The agent worker. Absent when this Kestrel has no session pool to run agents on; a program that asks for it then cannot start a run. */
  agentWorker?: (cascade: ModelCascade) => WorkerDriver;
  synthesizer?: (cascade: ModelCascade) => Synthesizer;
  /** The reviewer used by programs that opt in to the rung 2 audit. */
  auditor?: (cascade: ModelCascade) => Auditor;
  clock?: Clock;
  jail?: JailKind | "auto";
  /** Seeds parent selection. Tests pass `rng` to fix it outright. */
  seed?: number;
  rng?: () => number;
  /** Which provider and model each tier is on right now, for the cascade view. */
  tiers?: () => Record<ModelTier, { provider: string; model: string }>;
  /** Whether a connected provider offers a model. Without it, any name is taken. */
  offers?: (ref: ModelRef) => boolean;
  /** Finds out again whether Claude Code is signed in. Asked for only while the owner's models come from it. */
  refreshClaude?: () => Promise<void>;
  /** What the model a call runs on lists as its price. Without it, calls are reserved at the owner's price table alone. */
  listed?: CascadeDeps["listed"];
  /** The argv[0] verifier commands carry, so the guardian can reap them if Kestrel dies. */
  processTag?: string;
  /** How long a worker may ignore its abort before the engine gives up on it. */
  workerGraceMs?: number;
}

const JAIL_CLI = fileURLToPath(new URL("./jail-cli.ts", import.meta.url));

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Where a run was started from, so its milestones can be posted where the owner talks. */
export interface RunOrigin {
  workspaceId?: string;
}

export interface ArtifactView {
  artifact: ArtifactRef;
  files: Array<{ path: string; bytes: number; text?: string; truncated?: boolean; binary?: boolean }>;
}

const VIEW_TEXT_LIMIT = 256 * 1024;

const usesClaude = (c: CascadeConfig): boolean => c.source === CLAUDE_CODE || c.explorers.some((e) => e.provider === CLAUDE_CODE);

/** Owns programs, runs and the live event stream. The HTTP layer is a thin skin over this. */
export class SwarmService {
  readonly store: ProgramStore;
  readonly ledger: SpendLedger;
  readonly cascade: ModelCascade;
  readonly cascadeConfig: CascadeConfigStore;
  readonly settings: SwarmSettingsStore;
  readonly clock: Clock;
  private readonly active = new Map<string, RunExecution>();
  private readonly runProgram = new Map<string, string>();
  private readonly seqs = new Map<string, number>();
  private readonly listeners = new Map<string, Set<(e: SwarmEvent) => void>>();
  private readonly everyEvent = new Set<(e: SwarmEvent) => void>();
  private readonly origins = new Map<string, RunOrigin>();
  /** Each program's score by epoch, read from its run records and event logs once and kept current from the event stream. */
  private readonly histories = new Map<string, ScorePoint[]>();
  private readonly worker: WorkerDriver;
  private readonly agentWorker?: WorkerDriver;
  private readonly synthesizer?: Synthesizer;
  private readonly auditor?: Auditor;
  private readonly releaseLock: () => void;
  private readonly jailKind: JailKind;
  /** Every run's summary, read from disk once at start and kept current as runs save, so list routes never parse run records. */
  private readonly summaries = new Map<string, RunSummary>();
  private readonly runsOf = new Map<string, string[]>();
  private readonly fixed = new Map<string, { meta: ProgramMeta; spec: ProgramSpec }>();

  constructor(private readonly deps: SwarmDeps) {
    this.releaseLock = acquireEngineLock(join(deps.home, "swarm", "engine.lock"), deps.home);
    try {
      this.clock = deps.clock ?? SystemClock;
      this.jailKind = !deps.jail || deps.jail === "auto" ? detectJail() : deps.jail;
      this.store = new ProgramStore(join(deps.home, "programs"));
      this.ledger = new SpendLedger(join(deps.home, "swarm", "ledger.jsonl"), this.clock);
      this.cascadeConfig = new CascadeConfigStore(join(deps.home, "swarm", "cascade.json"));
      this.settings = new SwarmSettingsStore(join(deps.home, "swarm", "settings.json"));
      this.cascade = new ModelCascade({ client: deps.modelClient, ledger: this.ledger, config: () => this.cascadeConfig.get(), emit: (runId, e) => this.emit(runId, e), listed: deps.listed });
      this.worker = deps.worker(this.cascade);
      this.agentWorker = deps.agentWorker?.(this.cascade);
      this.synthesizer = deps.synthesizer?.(this.cascade);
      this.auditor = deps.auditor?.(this.cascade);
      this.markInterrupted();
      sweepStaleWork();
    } catch (err) {
      this.releaseLock();
      throw err;
    }
  }

  /** Every run record still saying `running` belongs to a process that is gone. Also fills the summary cache. */
  private markInterrupted(): void {
    for (const id of this.store.ids()) {
      for (const runId of this.store.runIds(id)) {
        this.runProgram.set(runId, id);
        try {
          const run = this.store.readRun(id, runId);
          if (!run) continue;
          if (run.status === "running") {
            const last = this.store.readEvents(id, runId).at(-1)?.seq ?? 0;
            this.seqs.set(runId, last);
            const stopped = { ...run, status: "stopped" as const, stopReason: "interrupted" as const, stopDetail: "Kestrel restarted before this run finished.", endedAt: this.clock.now() };
            this.store.writeRun(id, stopped);
            this.emit(runId, { type: "run-stopped", reason: "interrupted", detail: "Kestrel restarted before this run finished." });
            this.noteRun(id, stopped);
          } else this.noteRun(id, run);
        } catch (err) {
          console.error(`[swarm] run ${runId} of program ${id} was skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  private noteRun(programId: string, run: RunSummary): void {
    this.summaries.set(run.id, summaryOf(run));
    const ids = this.runsOf.get(programId) ?? [];
    if (!ids.includes(run.id)) this.runsOf.set(programId, [...ids, run.id]);
  }

  private emit(runId: string, input: SwarmEventInput): void {
    const programId = this.runProgram.get(runId);
    if (!programId) return;
    const seq = (this.seqs.get(runId) ?? this.store.readEvents(programId, runId).at(-1)?.seq ?? 0) + 1;
    this.seqs.set(runId, seq);
    const event = { ...input, seq, at: this.clock.now(), runId } as SwarmEvent;
    this.store.appendEvent(programId, event);
    this.noteHistory(programId, event);
    for (const fn of this.listeners.get(runId) ?? []) fn(event);
    for (const fn of this.everyEvent) fn(event);
  }

  /** Every run's live events, from now on. A listener that throws is ignored, so a broken one cannot stall a run. */
  subscribeAll(fn: (e: SwarmEvent) => void): () => void {
    const safe = (e: SwarmEvent) => {
      try {
        fn(e);
      } catch (err) {
        console.error(`[swarm] an event listener failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    this.everyEvent.add(safe);
    return () => this.everyEvent.delete(safe);
  }

  originOf(runId: string): RunOrigin | undefined {
    return this.origins.get(runId);
  }

  private noteHistory(programId: string, e: SwarmEvent): void {
    if (e.type === "promoted") this.histories.get(programId)?.push({ epoch: e.epoch, score: e.score, at: e.at, runId: e.runId });
    else if (e.type === "run-started" || e.type === "run-stopped") this.histories.delete(programId);
  }

  private historyOf(programId: string, frontier: FrontierState | null): ScorePoint[] {
    const cached = this.histories.get(programId);
    if (cached) return cached;
    const points: ScorePoint[] = [];
    // The summary cache already holds every run's start, so this reads event logs only, never a run record.
    const runs = (this.runsOf.get(programId) ?? []).flatMap((id) => this.summaries.get(id) ?? []).sort((a, b) => a.startedAt - b.startedAt);
    const first = runs.find((r) => r.startEpoch === 1);
    // A run that just began has not saved its record yet, so a frontier still at epoch 1 is the seed.
    if (first) points.push({ epoch: 1, score: first.startScore, at: first.startedAt, runId: first.id });
    else if (frontier?.head?.epoch === 1) points.push({ epoch: 1, score: frontier.head.score });
    for (const run of runs) {
      for (const e of this.store.readEvents(programId, run.id)) if (e.type === "promoted") points.push({ epoch: e.epoch, score: e.score, at: e.at, runId: e.runId });
    }
    points.sort((a, b) => a.epoch - b.epoch);
    if (points.length || !frontier) this.histories.set(programId, points);
    return points;
  }

  /** Live events of a run, from now on. Returns the unsubscribe function. */
  subscribe(runId: string, fn: (e: SwarmEvent) => void): () => void {
    const set = this.listeners.get(runId) ?? new Set();
    set.add(fn);
    this.listeners.set(runId, set);
    return () => set.delete(fn);
  }

  events(runId: string, after = 0): SwarmEvent[] {
    const programId = this.runProgram.get(runId);
    if (!programId) throw new NotFoundError(`No run ${runId}`);
    return this.store.readEvents(programId, runId, after);
  }

  /** A program's spec and meta never change after creation, so they are read once. */
  private fixedOf(id: string): { meta: ProgramMeta; spec: ProgramSpec } {
    let f = this.fixed.get(id);
    if (!f) {
      f = { meta: this.store.meta(id), spec: this.store.spec(id) };
      this.fixed.set(id, f);
    }
    return f;
  }

  private frontierOf(id: string): { frontier: FrontierState | null; problem?: string } {
    try {
      return { frontier: this.store.readFrontier(id) };
    } catch (err) {
      return { frontier: null, problem: err instanceof Error ? err.message : String(err) };
    }
  }

  private summarize(id: string): ProgramSummary {
    const { meta, spec } = this.fixedOf(id);
    const { frontier, problem } = this.frontierOf(id);
    return {
      id,
      ...(problem ? { problem } : {}),
      name: spec.name,
      objective: spec.objective,
      direction: spec.direction,
      unit: spec.unit ?? null,
      createdAt: meta.createdAt,
      seed: meta.seed,
      head: frontier?.head ?? null,
      history: this.historyOf(id, frontier),
      islandBests: frontier?.islands?.map((i) => i.elites[0]?.score ?? null) ?? [],
      runCount: this.runsOf.get(id)?.length ?? 0,
      activeRunId: [...this.active].find(([, e]) => e.running && e.summary().programId === id)?.[0] ?? null,
    };
  }

  /** Programs whose own files cannot be read are left out and logged, so one broken folder does not hide the rest. */
  programs(): ProgramSummary[] {
    const out: ProgramSummary[] = [];
    for (const id of this.store.ids()) {
      try {
        out.push(this.summarize(id));
      } catch (err) {
        console.error(`[swarm] program ${id} was skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  private requireProgram(id: unknown): string {
    if (!isProgramId(id)) throw new BadRequestError("that is not a program id");
    if (!this.store.has(id)) throw new NotFoundError(`No program ${id}`);
    return id;
  }

  program(id: string): ProgramDetail {
    this.requireProgram(id);
    return { ...this.summarize(id), spec: this.fixedOf(id).spec, frontier: this.frontierOf(id).frontier, runs: this.runs(id) };
  }

  /** With `reuse`, a folder that is already a program, file for file, gives back that program and its frontier. */
  createProgram(source: string, opts: { reuse?: boolean } = {}): ProgramDetail {
    if (typeof source !== "string" || !isAbsolute(source) || !existsSync(source) || !statSync(source).isDirectory()) throw new BadRequestError("path must be an absolute path to a program folder");
    try {
      return this.program((opts.reuse && this.store.findSame(source)) || this.store.create(source, this.clock.now()).meta.id);
    } catch (err) {
      if (err instanceof SpecError) throw new BadRequestError(`program.json is invalid: ${err.problems.join("; ")}`);
      if (err instanceof InvalidTreeError || err instanceof CorruptStateError) throw new BadRequestError(err.message);
      throw err;
    }
  }

  artifact(programId: string, artifactId: string): ArtifactView {
    this.requireProgram(programId);
    if (!this.store.hasArtifact(programId, artifactId)) throw new NotFoundError(`No artifact ${artifactId}`);
    const files = this.store.files(programId, artifactId);
    return {
      artifact: this.store.ref(programId, artifactId),
      files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, data]) => {
        if (data.includes(0)) return { path, bytes: data.length, binary: true };
        const truncated = data.length > VIEW_TEXT_LIMIT;
        return { path, bytes: data.length, text: data.subarray(0, VIEW_TEXT_LIMIT).toString("utf8"), ...(truncated ? { truncated } : {}) };
      }),
    };
  }

  startRun(programId: string, overrides: unknown, origin?: RunOrigin): RunSummary {
    this.requireProgram(programId);
    if (this.summarize(programId).activeRunId) throw new ConflictError("this program already has a run going; stop it first");
    if (this.cascadeConfig.problem) throw new ConflictError(`the cascade config could not be read, so the spend caps are unknown: ${this.cascadeConfig.problem}`);
    const config = this.cascadeConfig.get();
    const missing = this.notOffered(config.explorers);
    if (missing.length) throw new ConflictError(`no connected provider offers ${missing.join(" or ")}. Connect it, or take it off the explore models in Models and budget.`);
    const explore = this.tiers(config)?.[config.rules.explore];
    if (explore?.provider === CLAUDE_CODE && this.notOffered([explore]).length) throw new ConflictError("runs are set to use your Claude subscription, and Claude Code is not installed or not signed in. Sign in under Settings, Providers, or pick connected models in Models and budget.");
    if (explore && this.notOffered([explore]).length) throw new ConflictError(`the ${config.rules.explore} tier explores on ${modelName(explore)}, and no connected provider offers it. Connect one in the workbench under Settings, Providers, or give the tier another model.`);
    if (this.jailKind === "none" && !this.settings.get().allowUnjailed) throw new ConflictError("this machine has no OS jail, so candidate code could read the verifier's hidden files. Turn on allowUnjailed in the swarm settings to run anyway.");
    const { problem } = this.frontierOf(programId);
    if (problem) throw new ConflictError(`the program's frontier cannot be read, so a run would start over and overwrite it: ${problem}`);
    const spec = this.fixedOf(programId).spec;
    if (spec.worker === "agent" && !this.agentWorker) throw new ConflictError(`${spec.name} asks for the agent worker, which this Kestrel did not set up. Set "worker": "patch" in its program.json.`);
    if (spec.worker === "agent" && usesClaude(config)) throw new ConflictError(`${spec.name} asks for the agent worker, which cannot run on a Claude subscription. Set "worker": "patch" in its program.json, or pick connected models in Models and budget.`);
    let settings;
    try {
      settings = resolveSettings(spec, overrides);
    } catch (err) {
      if (err instanceof SpecError) throw new BadRequestError(`settings are invalid: ${err.problems.join("; ")}`);
      throw err;
    }
    const runId = `run-${randomBytes(4).toString("hex")}`;
    this.runProgram.set(runId, programId);
    this.seqs.set(runId, 0);
    if (origin) this.origins.set(runId, origin);
    this.cascade.beginRun(runId, settings.runCapUsd);
    const paths = this.store.paths(programId);
    const exec = new RunExecution({
      runId,
      programId,
      spec,
      settings,
      paths,
      store: this.store,
      clock: this.clock,
      cascade: this.cascade,
      worker: spec.worker === "agent" ? this.agentWorker! : this.worker,
      synthesizer: this.synthesizer,
      auditor: this.auditor,
      sandboxes: new SandboxRunner({ denyPaths: [paths.dir, this.deps.home], jail: this.jailKind, processTag: this.deps.processTag }),
      jailCli: JAIL_CLI,
      processTag: this.deps.processTag,
      workerGraceMs: this.deps.workerGraceMs,
      spendUsd: () => this.ledger.runUsd(runId),
      useOf: (id) => this.ledger.useOf(id),
      rng: this.deps.rng ?? mulberry32((this.deps.seed ?? Date.now()) + this.runProgram.size),
      emit: (e) => this.emit(runId, e),
      save: (d) => {
        this.store.writeRun(programId, d);
        this.noteRun(programId, d);
      },
    });
    this.active.set(runId, exec);
    void exec.done.finally(() => this.active.delete(runId));
    return exec.summary();
  }

  /** The runs going right now. */
  activeRuns(): string[] {
    return [...this.active.keys()];
  }

  /** Asks the run to stop and waits briefly for it to settle. */
  async stopRun(runId: string, reason: RunStopReason = "stopped-by-owner"): Promise<RunSummary> {
    const exec = this.active.get(runId);
    if (!exec) return this.run(runId);
    exec.stop(reason);
    await Promise.race([exec.done, new Promise((r) => setTimeout(r, 5000).unref())]);
    return exec.summary();
  }

  /** Resolves when the run has stopped. For tests and shutdown. */
  whenStopped(runId: string): Promise<RunSummary> {
    const exec = this.active.get(runId);
    return exec ? exec.done : Promise.resolve(this.run(runId));
  }

  runs(programId?: string): RunSummary[] {
    if (programId !== undefined) this.requireProgram(programId);
    const out: RunSummary[] = [];
    const seen = new Set<string>();
    for (const [runId, summary] of this.summaries) {
      if (programId && summary.programId !== programId) continue;
      seen.add(runId);
      out.push(this.active.get(runId)?.summary() ?? summary);
    }
    for (const [runId, exec] of this.active) if (!seen.has(runId) && (!programId || this.runProgram.get(runId) === programId)) out.push(exec.summary());
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }

  run(runId: string): RunDetail {
    const programId = this.runProgram.get(runId);
    if (!programId) throw new NotFoundError(`No run ${runId}`);
    const live = this.active.get(runId);
    const detail = live?.detail() ?? this.store.readRun(programId, runId);
    if (!detail) throw new NotFoundError(`No run ${runId}`);
    return detail;
  }

  /** What a run proved. Read from its own record, so a finished run reports the same thing whatever later runs did to the program. */
  report(runId: string): RunReport {
    const run = this.runs().find((r) => r.id === runId);
    if (!run) throw new NotFoundError(`No run ${runId}`);
    const { spec, meta } = this.fixedOf(run.programId);
    const detail = this.run(runId);
    const workers = new Map(detail.waves.flatMap((w) => w.trajectories).map((t) => [t.id, t]));
    const files = (id: string) => this.store.files(run.programId, id);
    /** The heads this run has had, by artifact. */
    const heads = new Map<string, number>();
    let artifact: string | null = null;
    const promotions: PromotionProof[] = [];
    for (const e of this.events(runId)) {
      if (e.type === "run-started" && e.artifact) heads.set((artifact = e.artifact), e.epoch);
      if (e.type !== "promoted") continue;
      const worker = workers.get(e.trajectoryId);
      const before = artifact;
      const { strategy, angle, model } = worker?.brief ?? {};
      artifact = e.artifact ?? null;
      promotions.push({
        epoch: e.epoch,
        trajectoryId: e.trajectoryId,
        wave: worker?.wave ?? Number(/-w(\d+)-/.exec(e.trajectoryId)?.[1] ?? 0),
        score: e.score,
        over: e.previousScore,
        gain: relativeGain(spec.direction, e.score, e.previousScore),
        artifact,
        brief: strategy ? { strategy, ...(angle ? { angle } : {}), ...(model ? { model } : {}) } : null,
        // A synthesis pass is no worker of its own and always starts from the head.
        builtOn: !before ? null : !worker ? { epoch: heads.get(before)! } : heads.has(worker.parent.id) ? { epoch: heads.get(worker.parent.id)! } : { island: worker.island },
        whole: e.whole ?? false,
        changes: before && artifact ? changesBetween(files(before), files(artifact)) : [],
        at: e.at,
      });
      if (artifact) heads.set(artifact, e.epoch);
    }
    return {
      run,
      program: { id: meta.id, name: spec.name, objective: spec.objective, direction: spec.direction, unit: spec.unit ?? null, minImprovement: spec.minImprovement },
      gain: promotions.length ? relativeGain(spec.direction, run.bestScore, run.startScore) : 0,
      promotions,
      endings: endingsOf(detail),
      artifact: artifact ? this.store.ref(run.programId, artifact) : null,
      changes: artifact ? changesBetween(files(meta.seed.id), files(artifact)) : [],
    };
  }

  cascadeView(): CascadeView {
    const recent = this.runs().slice(0, 20).map((r) => r.id);
    const config = this.cascadeConfig.get();
    const tiers = this.tiers(config);
    return { config, tiers, missing: this.notOffered([...(tiers ? [tiers[config.rules.explore]] : []), ...config.explorers]), spend: this.ledger.summary((id) => this.cascade.capFor(id), config.dailyCapUsd, recent), jail: this.jailKind, settings: this.settings.get(), ledger: this.ledger.recent(12), problem: this.cascadeConfig.problem };
  }

  setSettings(raw: unknown): SwarmSettings {
    try {
      return this.settings.set(raw);
    } catch (err) {
      if (err instanceof SpecError) throw new BadRequestError(`swarm settings are invalid: ${err.problems.join("; ")}`);
      throw err;
    }
  }

  /** What each tier runs on under `config`. Null when this service was not told what is connected. */
  private tiers(config: CascadeConfig): Record<ModelTier, ModelRef> | null {
    return config.source === CLAUDE_CODE ? CLAUDE_TIERS : (this.deps.tiers?.() ?? null);
  }

  /** Brings what is known about the owner's models up to date, before it is shown or a run depends on it. */
  async refreshModels(): Promise<void> {
    if (usesClaude(this.cascadeConfig.get())) await this.deps.refreshClaude?.();
  }

  /** Those of `models` that no connected provider can answer for. */
  private notOffered(models: ModelRef[]): string[] {
    return models.filter((e) => this.deps.offers?.(e) === false).map(modelName);
  }

  setCascade(raw: unknown): CascadeConfig {
    try {
      const missing = this.notOffered(parseCascadeConfig(raw).explorers);
      if (missing.length) throw new SpecError(missing.map((name) => `no connected provider offers ${name}`));
      return this.cascadeConfig.set(raw);
    } catch (err) {
      if (err instanceof SpecError) throw new BadRequestError(`cascade config is invalid: ${err.problems.join("; ")}`);
      throw err;
    }
  }

  /** Stops every run for a process that is going down. They are recorded as interrupted. Nothing a run started outlives this. */
  async shutdown(): Promise<void> {
    await Promise.all([...this.active.keys()].map((id) => this.stopRun(id, "interrupted")));
    killAllChildren();
    this.releaseLock();
  }
}

const summaryOf = (d: RunSummary): RunSummary => ({
  id: d.id,
  programId: d.programId,
  status: d.status,
  ...(d.stopReason ? { stopReason: d.stopReason } : {}),
  ...(d.stopDetail ? { stopDetail: d.stopDetail } : {}),
  startedAt: d.startedAt,
  ...(d.endedAt ? { endedAt: d.endedAt } : {}),
  wavesRun: d.wavesRun,
  wavesPlanned: d.wavesPlanned,
  startEpoch: d.startEpoch,
  epoch: d.epoch,
  startScore: d.startScore,
  bestScore: d.bestScore,
  promotions: d.promotions,
  spendUsd: d.spendUsd,
  ...(d.cost ? { cost: d.cost } : {}),
  ...(d.coverage ? { coverage: d.coverage } : {}),
});

function changesBetween(before: FileMap, after: FileMap): FileChange[] {
  return [...diffTrees(before, after)].map(([path, data]) => ({ path, change: data === null ? ("deleted" as const) : before.has(path) ? ("changed" as const) : ("added" as const) })).sort((a, b) => a.path.localeCompare(b.path));
}

/** How the workers that finished without a promotion ended, grouped, the commonest first. */
function endingsOf(detail: RunDetail): Ending[] {
  const groups = new Map<string, Ending>();
  for (const t of detail.waves.flatMap((w) => w.trajectories)) {
    const ended = endingOf(t);
    if (!ended) continue;
    const key = `${ended.reason} ${ended.rung}`;
    const before = groups.get(key);
    groups.set(key, { ...before, ...ended, count: (before?.count ?? 0) + 1 });
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

function endingOf(t: Trajectory): Omit<Ending, "count"> | null {
  switch (t.status) {
    case "failed":
      return { reason: "no-answer", rung: null, note: t.error };
    case "abandoned":
      return { reason: t.reason, rung: null };
    case "rejected":
      return { reason: t.reason, rung: null };
    case "pruned": {
      const note = t.reason === "rung-failed" ? t.results.at(-1)?.note : undefined;
      return { reason: t.reason, rung: t.rung, ...(note ? { note } : {}) };
    }
    default:
      return null;
  }
}
