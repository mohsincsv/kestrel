import type { ArtifactRef, Brief, Direction, Lease, Metrics, ModelRef, ProgramSpec, SubmissionRejection, SwarmEventInput, TabuEntry, Trajectory, TrajectoryStatus } from "../../shared/swarm.js";
import { BriefBook } from "./briefs.js";
import type { Clock, Timer } from "./clock.js";
import type { FrontierArchive } from "./frontier-archive.js";
import type { ProgramStore } from "./program-store.js";
import type { TabuMemory } from "./tabu-memory.js";

/** Everything a worker is told. There is deliberately no field for earlier chat or transcripts. */
export interface Handoff {
  trajectoryId: string;
  objective: string;
  direction: Direction;
  protectedPaths: string[];
  parent: ArtifactRef;
  parentScore: number;
  parentMetrics: Metrics;
  /** What this worker is asked to do that the others in its wave are not. */
  brief: Brief;
  /** Change sets already ruled out: why, at which rung and where. Never the verifier's note, which can quote hidden cases. */
  tabu: Array<Pick<TabuEntry, "reason" | "rung" | "paths">>;
  /** The parent's files. A file too large or not text is listed without `text`. */
  files: Array<{ path: string; bytes: number; text?: string }>;
}

const FILE_TEXT_LIMIT = 64 * 1024;
const TOTAL_TEXT_LIMIT = 256 * 1024;

export interface SchedulerDeps {
  clock: Clock;
  archive: FrontierArchive;
  tabu: TabuMemory;
  store: ProgramStore;
  programId: string;
  spec: ProgramSpec;
  islands: number;
  /** Models that explore beside the tier's own. A wave's workers are spread over them. */
  explorers?: readonly ModelRef[];
  leaseMs: number;
  maxAttempts: number;
  rng: () => number;
  emit: (event: SwarmEventInput) => void;
  /** Called with a trajectory whose expired lease was granted again, so its next attempt can start. */
  onRegrant: (t: Leased) => void;
}

const LEGAL: Record<TrajectoryStatus, readonly TrajectoryStatus[]> = {
  leased: ["submitted", "expired", "failed"],
  expired: ["leased", "abandoned"],
  submitted: ["verifying", "pruned"],
  verifying: ["verifying", "pruned", "passed"],
  passed: ["queued"],
  queued: ["promoted", "rejected"],
  abandoned: [],
  failed: [],
  pruned: [],
  promoted: [],
  rejected: [],
};

const WORKING: readonly TrajectoryStatus[] = ["leased", "expired"];

export type SubmitResult = { ok: true } | { ok: false; reason: SubmissionRejection };
export type Leased = Extract<Trajectory, { status: "leased" }> & { brief: Brief };

/** Hands out leased trajectories and keeps their table. Only legal status moves are applied. */
export class SwarmScheduler {
  private table = new Map<string, Trajectory>();
  private latestToken = new Map<string, number>();
  private timers = new Map<string, Timer>();
  private aborts = new Map<string, AbortController>();
  private waiters = new Map<string, Array<(t: Trajectory) => void>>();
  private tokenSeq = 0;
  private claims = 0;
  private readonly briefs: BriefBook;

  constructor(private readonly deps: SchedulerDeps) {
    this.briefs = new BriefBook(deps.spec, deps.explorers);
  }

  get(id: string): Trajectory | undefined {
    return this.table.get(id);
  }

  all(): Trajectory[] {
    return [...this.table.values()];
  }

  signal(id: string): AbortSignal {
    return this.aborts.get(id)!.signal;
  }

  /** The minimal state a worker gets for `t`. */
  handoff(t: Leased): Handoff {
    const { store, programId, spec, archive, tabu } = this.deps;
    const parentElite = archive.elite(t.island, t.parent.id) ?? archive.head;
    let budget = TOTAL_TEXT_LIMIT;
    const files = [...store.files(programId, t.parent.id)].sort(([a], [b]) => a.localeCompare(b)).map(([path, data]) => {
      const text = data.length <= FILE_TEXT_LIMIT && data.length <= budget && !data.includes(0) ? data.toString("utf8") : undefined;
      if (text !== undefined) budget -= data.length;
      return { path, bytes: data.length, ...(text === undefined ? {} : { text }) };
    });
    return {
      trajectoryId: t.id,
      objective: spec.objective,
      direction: spec.direction,
      protectedPaths: spec.protectedPaths,
      parent: t.parent,
      parentScore: parentElite.score,
      parentMetrics: parentElite.metrics,
      brief: t.brief,
      tabu: tabu.list().map(({ reason, rung, paths }) => ({ reason, ...(rung === undefined ? {} : { rung }), paths })),
      files,
    };
  }

  /** Starts trajectory `index` of `wave`: picks its island and parent and grants the first lease. Islands take turns across the whole run, so a wave smaller than the island count still reaches them all. */
  claim(runId: string, wave: number, index: number): Leased {
    const island = this.claims++ % this.deps.islands;
    const parent = this.deps.archive.selectParent(island, this.deps.rng);
    const id = `${runId}-w${wave}-t${index}`;
    const brief = this.briefs.next(wave, island, parent.score);
    const base = { id, runId, wave, index, island, parent: parent.artifact, brief, attempt: 1 };
    const t: Leased = { ...base, status: "leased", lease: this.grant(id) };
    this.table.set(id, t);
    this.deps.emit({ type: "trajectory-leased", trajectoryId: id, wave, island, token: t.lease.token, attempt: 1, expiresAt: t.lease.expiresAt, parent: parent.artifact, brief });
    return t;
  }

  private grant(id: string): Lease {
    const lease: Lease = { token: ++this.tokenSeq, expiresAt: this.deps.clock.now() + this.deps.leaseMs };
    this.latestToken.set(id, lease.token);
    this.aborts.set(id, new AbortController());
    this.arm(id, lease);
    return lease;
  }

  private arm(id: string, lease: Lease): void {
    this.timers.get(id)?.cancel();
    this.timers.set(id, this.deps.clock.setTimeout(() => this.expire(id, lease.token), Math.max(1, lease.expiresAt - this.deps.clock.now())));
  }

  /** Pushes a live lease's expiry out by a full lease. A zombie holding an old token cannot renew. */
  renew(id: string, token: number): Lease | null {
    const t = this.table.get(id);
    if (t?.status !== "leased" || t.lease.token !== token || this.deps.clock.now() >= t.lease.expiresAt) return null;
    const lease: Lease = { token, expiresAt: this.deps.clock.now() + this.deps.leaseMs };
    this.table.set(id, { ...t, lease });
    this.arm(id, lease);
    return lease;
  }

  private expire(id: string, token: number): void {
    const t = this.table.get(id);
    if (t?.status !== "leased" || t.lease.token !== token) return;
    if (this.deps.clock.now() < t.lease.expiresAt) {
      this.arm(id, t.lease);
      return;
    }
    this.aborts.get(id)?.abort(new Error("lease expired"));
    this.deps.emit({ type: "lease-expired", trajectoryId: id, token });
    const { lease, status: _s, ...rest } = t as Leased;
    this.move(id, { ...rest, status: "expired", lastLease: lease });
    if (t.attempt >= this.deps.maxAttempts) {
      this.move(id, { ...rest, status: "abandoned", reason: "max-attempts" });
      return;
    }
    const regranted: Leased = { ...rest, attempt: t.attempt + 1, status: "leased", lease: this.grant(id) };
    this.move(id, regranted);
    this.deps.emit({ type: "lease-reclaimed", trajectoryId: id, token: regranted.lease.token, attempt: regranted.attempt });
    this.deps.onRegrant(regranted);
  }

  /** Accepts a candidate only from the trajectory's current, unexpired lease. */
  submit(id: string, token: number, candidate: ArtifactRef, changedPaths: string[], fingerprint: string): SubmitResult {
    const reject = (reason: SubmissionRejection): SubmitResult => {
      this.deps.emit({ type: "submission-rejected", trajectoryId: id, reason });
      return { ok: false, reason };
    };
    const t = this.table.get(id);
    if (!t) return reject("unknown-trajectory");
    const latest = this.latestToken.get(id)!;
    if (token < latest) return reject("stale-token");
    if (t.status === "leased") {
      if (token !== t.lease.token) return reject("stale-token");
      if (this.deps.clock.now() >= t.lease.expiresAt) {
        this.expire(id, token);
        return reject("lease-expired");
      }
      this.timers.get(id)?.cancel();
      this.move(id, { ...this.base(t), status: "submitted", candidate, changedPaths, fingerprint });
      this.deps.emit({ type: "trajectory-submitted", trajectoryId: id, candidate, changedPaths });
      return { ok: true };
    }
    return reject(t.status === "expired" || t.status === "abandoned" ? "lease-expired" : "not-leased");
  }

  /** Records that the worker holding `token` crashed. A worker that was already reclaimed is ignored. */
  fail(id: string, token: number, error: string): void {
    const t = this.table.get(id);
    if (t?.status !== "leased" || t.lease.token !== token) return;
    this.timers.get(id)?.cancel();
    this.move(id, { ...this.base(t), status: "failed", error });
  }

  base(t: Trajectory) {
    return { id: t.id, runId: t.runId, wave: t.wave, index: t.index, island: t.island, parent: t.parent, brief: t.brief, attempt: t.attempt };
  }

  /** Applies a status move, refusing an illegal one. */
  move(id: string, next: Trajectory): Trajectory {
    const prev = this.table.get(id);
    if (!prev || !LEGAL[prev.status].includes(next.status)) throw new Error(`illegal trajectory move ${prev?.status ?? "none"} -> ${next.status} for ${id}`);
    this.table.set(id, next);
    if (!WORKING.includes(next.status)) {
      for (const w of this.waiters.get(id) ?? []) w(next);
      this.waiters.delete(id);
    }
    return next;
  }

  /** Resolves once the trajectory has left the worker phase (submitted, failed, abandoned or beyond). */
  whenSettled(id: string): Promise<Trajectory> {
    const t = this.table.get(id)!;
    if (!WORKING.includes(t.status)) return Promise.resolve(t);
    return new Promise((resolve) => this.waiters.set(id, [...(this.waiters.get(id) ?? []), resolve]));
  }

  /** Cancels every timer, aborts every worker and fails the trajectories still leased. For a run that is stopping. */
  shutdown(reason: string): void {
    for (const timer of this.timers.values()) timer.cancel();
    for (const t of this.table.values()) if (t.status === "leased") this.move(t.id, { ...this.base(t), status: "failed", error: reason });
    for (const ctrl of this.aborts.values()) ctrl.abort(new Error(reason));
  }
}
