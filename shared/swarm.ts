// The swarm engine's data shapes, shared by the server (server/swarm) and the UI.
import type { ModelTier } from "./types.js";

export type Direction = "maximize" | "minimize";
export type Rung = 0 | 1 | 2;
export const RUNGS: readonly Rung[] = [0, 1, 2];
export type Metrics = Record<string, number>;

/** A content-addressed snapshot of a directory: `id` is the sha256 over its sorted paths and file contents. */
export interface ArtifactRef {
  id: string;
  fileCount: number;
  bytes: number;
}

export interface RungSpec {
  /** argv with the placeholders {node}, {candidate}, {verifier} and {holdout}. The last stdout line is the JSON result. */
  command: string[];
  timeoutMs: number;
}

/** A MAP-Elites cell axis: `metric` binned into `bins` equal slices of [min, max]. */
export interface NicheSpec {
  metric: string;
  min: number;
  max: number;
  bins: number;
}

export interface RunSettings {
  waves: number;
  waveSize: number;
  /** Workers running at once inside a wave. */
  concurrency: number;
  /** Successive-halving factor: a rung promotes the top 1/eta of the candidates it has seen. */
  eta: number;
  leaseMs: number;
  maxAttempts: number;
  /** Stop the run after this many waves in a row without a promotion. 0 never stops for stagnation. */
  stopAfterStagnantWaves: number;
  migrateEvery: number;
  cullEvery: number;
  tabuTtlWaves: number;
  tabuMaxEntries: number;
  /** Caps this run's spend below the cascade's per-run cap. */
  runCapUsd?: number;
}

/** An optional adversarial review of a candidate's change set by the audit-tier model, after the top rung's command passes. */
export interface AuditSpec {
  /** A change set bigger than this many bytes cannot be reviewed, and fails the audit. */
  maxBytes: number;
}

/** What does a trajectory's work: `patch` is one completion that returns file edits, `agent` is a short agent session that edits its execroot through a confined tool. */
export type WorkerKind = "patch" | "agent";
export const WORKER_KINDS: readonly WorkerKind[] = ["patch", "agent"];

/** How a worker is asked to search: improve the parent's approach, replace it, take work out of it, or drop an assumption it makes. */
export type Strategy = "refine" | "rethink" | "simplify" | "question";
export const STRATEGIES: readonly Strategy[] = ["refine", "rethink", "simplify", "question"];

/** What one worker is asked to do that the others in its wave are not. */
export interface Brief {
  strategy: Strategy;
  /** The model that does the work, when it is one of the owner's extra explore models. The worker is not told. */
  model?: ModelRef;
  /** Where to look, one of the program's `angles`. */
  angle?: string;
  /** The verified score to aim for, when the program's scores have a known end to aim at. */
  goal?: number;
}

export interface ProgramSpec {
  name: string;
  objective: string;
  direction: Direction;
  worker: WorkerKind;
  /** What a score is measured in, shown after every score: `ms`, `M cycles per list`. */
  unit?: string;
  /** A verified score that ends a run with `target-reached`. */
  target?: number;
  rungs: [RungSpec, RungSpec, RungSpec];
  /** The smallest relative gain over the head that counts as an improvement, for noisy scores. 0.05 means 5 percent. */
  minImprovement: number;
  /** Present when the program opts in to the rung 2 audit. */
  audit: AuditSpec | null;
  /** Artifact paths (files or directory prefixes) a candidate may never change. */
  protectedPaths: string[];
  islands: number;
  slotsPerIsland: number;
  niches: NicheSpec[];
  /** The strategies a wave spreads its workers over. */
  strategies: Strategy[];
  /** Parts of the problem or ideas worth a look, spread over a wave's workers. Workers read them, so nothing hidden belongs here. */
  angles: string[];
  run: Partial<RunSettings>;
}

export interface Elite {
  artifact: ArtifactRef;
  score: number;
  metrics: Metrics;
  epoch: number;
  island: number;
  niche?: string;
  parent?: string;
  runId?: string;
  wave?: number;
}

export interface Niche {
  key: string;
  elite: Elite;
}

export interface Island {
  index: number;
  elites: Elite[];
  niches: Niche[];
}

export interface FrontierHead {
  artifact: ArtifactRef;
  score: number;
  metrics: Metrics;
  epoch: number;
}

export interface FrontierState {
  /** Grows by one on every successful write. A write that names any other epoch is refused. */
  epoch: number;
  head: FrontierHead;
  islands: Island[];
}

export interface Lease {
  /** Monotonic across the whole scheduler: a re-granted lease always has a higher token than the one it replaces. */
  token: number;
  expiresAt: number;
}

export interface RungResult {
  rung: Rung;
  pass: boolean;
  score?: number;
  metrics?: Metrics;
  note?: string;
  /** Set on rung 2 when the program has an audit and the command passed. */
  audit?: { pass: boolean; reason: string };
  ms: number;
}

export type PruneReason = "rung-failed" | "asha-halved" | "verifier-tamper" | "tabu" | "duplicate" | "no-change" | "invalid-candidate" | "verifier-error" | "stopped";
export type SubmissionRejection = "stale-token" | "lease-expired" | "not-leased" | "unknown-trajectory" | "invalid-candidate" | "verifier-tamper";
export type PromotionRejection = "merge-conflict" | "post-merge-failed" | "regression" | "no-improvement" | "stale-epoch" | "stopped";

interface TrajectoryBase {
  id: string;
  runId: string;
  wave: number;
  index: number;
  island: number;
  parent: ArtifactRef;
  /** Missing on trajectories recorded before workers had briefs. */
  brief?: Brief;
  /** 1 for the first lease; grows with every reclaim. */
  attempt: number;
}

export type Trajectory = TrajectoryBase &
  (
    | { status: "leased"; lease: Lease }
    | { status: "expired"; lastLease: Lease }
    | { status: "abandoned"; reason: "max-attempts" }
    | { status: "failed"; error: string }
    | { status: "submitted"; candidate: ArtifactRef; changedPaths: string[]; fingerprint: string }
    | { status: "verifying"; candidate: ArtifactRef; changedPaths: string[]; fingerprint: string; rung: Rung; results: RungResult[] }
    | { status: "pruned"; candidate: ArtifactRef | null; reason: PruneReason; rung: Rung | null; results: RungResult[] }
    | { status: "passed"; candidate: ArtifactRef; changedPaths: string[]; fingerprint: string; score: number; metrics: Metrics; results: RungResult[] }
    | { status: "queued"; candidate: ArtifactRef; changedPaths: string[]; fingerprint: string; score: number; metrics: Metrics; results: RungResult[] }
    | { status: "promoted"; candidate: ArtifactRef; epoch: number; score: number; results: RungResult[] }
    /** Not promoted. `kept` when it still earned a place on its own island, where later workers can build on it. */
    | { status: "rejected"; candidate: ArtifactRef; reason: PromotionRejection; kept?: true; score: number; results: RungResult[] }
  );

export type TrajectoryStatus = Trajectory["status"];

/** Where one trajectory's time, tokens and money went. Grows as the trajectory moves through its wave. */
export interface TrajectoryCost {
  /** From the start of the wave until a worker slot was free. */
  queueMs: number;
  /** Worker time, over every attempt. */
  workMs: number;
  /** From submission to the gate's decision, less `verifyMs`: waiting for a verifier slot, for the rung's ranking or for the audit. */
  verifyWaitMs: number;
  /** Rung commands. */
  verifyMs: number;
  /** The promotion queue's work on this candidate: the merge, its re-check and the readings beside the head. */
  promoteMs: number;
  /** The size of the parent text the worker was handed, once per attempt. */
  handoffBytes: number;
  /** Times the worker scored its own copy on rung 0, and times it ran code of its own. Their time is part of `workMs`. */
  checks: number;
  probes: number;
  /** Model calls made for this trajectory, by its worker and its audit. */
  calls: number;
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

/** Trajectory costs added up over a wave or a run. A synthesis pass belongs to no trajectory, so only `spendUsd` holds it. */
export interface RunCost extends TrajectoryCost {
  /** Spent on trajectories that failed, were abandoned or were pruned. */
  wastedUsd: number;
}

/** How much ground a run has covered so far, to read beside its best score. */
export interface Coverage {
  /** Distinct candidates the verifier has run. */
  tried: number;
  /** Distinct candidates that passed every rung. */
  verified: number;
  /** Filled cells of the program's niche grid over all its islands, when it has one. Islands outlive a run, so this does too. */
  niches?: { filled: number; total: number };
}

/** A trajectory as a run reports it. Runs recorded before costs were kept have none. */
export type TrajectoryRecord = Trajectory & { cost?: TrajectoryCost };

export interface WaveStats {
  size: number;
  submitted: number;
  pruned: number;
  passed: number;
  promoted: number;
  rejected: number;
  /** Of the rejected, how many earned a place on their island. Missing on waves recorded before islands kept them. */
  kept?: number;
  failed: number;
  abandoned: number;
  /** Rung evaluations this wave, indexed by rung. */
  evaluations: [number, number, number];
  epoch: number;
  bestScore: number;
  /** The run's spend up to the end of this wave. This and the two below are missing on waves recorded before they were kept. */
  spendUsd?: number;
  cost?: RunCost;
  coverage?: Coverage;
}

export interface Wave {
  wave: number;
  startedAt: number;
  endedAt?: number;
  exploreTier: ModelTier;
  trajectories: TrajectoryRecord[];
  stats?: WaveStats;
}

export type QueueItem =
  | { trajectoryId: string; candidate: ArtifactRef; score: number; island: number; kind: "winner" | "synthesis"; status: "waiting" | "processing" }
  | { trajectoryId: string; candidate: ArtifactRef; score: number; island: number; kind: "winner" | "synthesis"; status: "promoted"; epoch: number }
  | { trajectoryId: string; candidate: ArtifactRef; score: number; island: number; kind: "winner" | "synthesis"; status: "rejected"; reason: PromotionRejection; kept?: true };

export type TabuReason = "rung-failed" | "regression" | "post-merge-failed";

export interface TabuEntry {
  fingerprint: string;
  reason: TabuReason;
  /** The rung the change failed at, when it failed one. Workers are told this and the paths, never the note. */
  rung?: Rung;
  paths: string[];
  /** What the verifier said. For the owner's eyes only: it can quote hidden cases, so it never reaches a worker. */
  note: string;
  wave: number;
  expiresWave: number;
  /** How many candidates this entry has caught, whether they were dropped or let through by the aspiration rule. */
  hits: number;
}

export type CascadePurpose = "explore" | "audit" | "synthesis";

export interface TierPrice {
  inputPerMTok: number;
  outputPerMTok: number;
}

/** A model by its provider and id, as Settings names them. */
export interface ModelRef {
  provider: string;
  model: string;
}

/** Where a run's tiers get their models: the ones connected in Settings, or the owner's Claude subscription through Claude Code. */
export type ModelSource = "connected" | "claude-code";

/** The provider name of a model that Claude Code answers for. */
export const CLAUDE_CODE = "claude-code";

/** The tiers when the source is the Claude subscription. */
export const CLAUDE_TIERS: Record<ModelTier, ModelRef> = {
  economy: { provider: CLAUDE_CODE, model: "claude-haiku-5-5" },
  balanced: { provider: CLAUDE_CODE, model: "claude-sonnet-5-5" },
  frontier: { provider: CLAUDE_CODE, model: "claude-opus-5-5" },
};

/** A model that explores beside the explore tier's own, with the price its calls are reserved at. */
export interface Explorer extends ModelRef, TierPrice {}

export interface CascadeConfig {
  source: ModelSource;
  /** Explore starts at its rule's tier and moves one tier up after this many waves in a row without a promotion. */
  stagnationWaves: number;
  /** The tier each purpose uses. Explore's is where it starts; audit and synthesis stay put. */
  rules: Record<CascadePurpose, ModelTier>;
  perRunCapUsd: number;
  dailyCapUsd: number;
  maxOutputTokens: number;
  /** Used when a provider reports a zero cost (local and test models), and as the upper bound a call reserves. */
  prices: Record<ModelTier, TierPrice>;
  /** A wave's workers are spread over the explore tier's model and these. Empty unless the owner adds some. */
  explorers: Explorer[];
}

/** One settled model call in the spend ledger. */
export interface LedgerLine {
  at: number;
  day: string;
  runId: string;
  /** The trajectory the call was made for, when it was made for one. */
  trajectoryId?: string;
  purpose: CascadePurpose;
  /** Null when the call went to one of the extra explore models, which belong to no tier. */
  tier: ModelTier | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  reservedUsd: number;
  costUsd: number;
  priced: "provider" | "table" | "reservation";
  /** `failed` when the call errored or was aborted and was charged at what it reported using, or at its whole reservation. */
  status: "ok" | "failed";
  /** Set when the settled cost passed what was reserved, which means the price table is below the provider's real prices. */
  overrun?: true;
}

/** What `GET /api/swarm/cascade` returns: the rules, where each tier points, spend against the caps and the owner's safety state. */
export interface CascadeView {
  config: CascadeConfig;
  tiers: Record<ModelTier, { provider: string; model: string }> | null;
  /** The models exploring needs that no connected provider offers. A run is refused until this is empty. */
  missing: string[];
  spend: SpendSummary;
  jail: JailKind;
  settings: SwarmSettings;
  /** The latest settled model calls, newest first. */
  ledger: LedgerLine[];
  /** Why the saved cascade config could not be read, when it could not. */
  problem: string | null;
}

export type JailKind = "sandbox-exec" | "bwrap" | "none";

export interface RunSpend {
  runId: string;
  usd: number;
  capUsd: number;
  calls: number;
}

export interface SpendSummary {
  day: string;
  dayUsd: number;
  dayCapUsd: number;
  calls: number;
  runs: RunSpend[];
}

export type RunStopReason = "waves-done" | "target-reached" | "stagnated" | "spend-cap" | "model-unavailable" | "stopped-by-owner" | "interrupted" | "error";

export interface RunSummary {
  id: string;
  programId: string;
  status: "running" | "stopped";
  stopReason?: RunStopReason;
  stopDetail?: string;
  startedAt: number;
  endedAt?: number;
  wavesRun: number;
  wavesPlanned: number;
  startEpoch: number;
  epoch: number;
  startScore: number;
  bestScore: number;
  promotions: number;
  spendUsd: number;
  /** Missing, like `coverage`, on runs recorded before costs were kept. */
  cost?: RunCost;
  coverage?: Coverage;
}

export interface RunDetail extends RunSummary {
  settings: RunSettings;
  exploreTier: ModelTier;
  waves: Wave[];
  queue: QueueItem[];
  tabu: TabuEntry[];
  /** Rung evaluations over the whole run, indexed by rung. */
  evaluations: [number, number, number];
}

export interface FileChange {
  path: string;
  change: "added" | "changed" | "deleted";
}

/** One step of the head during a run: the evidence for it, who made it and what it was made from. */
export interface PromotionProof {
  epoch: number;
  trajectoryId: string;
  wave: number;
  /** The medians of the readings taken side by side before the promotion: the new head's, and the old head's. */
  score: number;
  over: number;
  /** How much better, as a share of the old head's reading. */
  gain: number;
  artifact: string | null;
  /** What the worker was asked to do and on which extra explore model. Null when a synthesis pass combined several changes. */
  brief: Pick<Brief, "strategy" | "angle" | "model"> | null;
  /** The version the change was written against: a head by its epoch, or a design an island kept to itself. */
  builtOn: { epoch: number } | { island: number } | null;
  /** True when it replaced the old head outright. Otherwise the change was merged onto it. */
  whole: boolean;
  /** How the new head differs from the one before it. */
  changes: FileChange[];
  at: number;
}

/** How workers that were not promoted ended. One for each reason and rung. */
export interface Ending {
  count: number;
  reason: PruneReason | PromotionRejection | "no-answer" | "max-attempts";
  rung: Rung | null;
  /** What the verifier, or the worker's error, said of the latest one. It can quote hidden cases and what a candidate printed. */
  note?: string;
}

/** What a run proved, for whoever has to act on it. */
export interface RunReport {
  run: RunSummary;
  program: Pick<ProgramSummary, "id" | "name" | "objective" | "direction" | "unit"> & { minImprovement: number };
  /** The head's score at the end of the run against its score at the start, as a share of the start. 0 when nothing was promoted. */
  gain: number;
  promotions: PromotionProof[];
  /** Everyone else, the commonest ending first. */
  endings: Ending[];
  /** The head when the run ended. Null for a run recorded before artifacts were kept in its events. */
  artifact: ArtifactRef | null;
  /** How that artifact differs from the program's seed, which is what there is to apply. */
  changes: FileChange[];
}

/** Owner switches that loosen the engine's safety defaults. Every one is off until the owner turns it on. */
export interface SwarmSettings {
  /** Lets runs start on a machine with no OS jail, where candidate code could read hidden files. */
  allowUnjailed: boolean;
}

/** The head's score at one epoch: the seed's, then every promotion. */
export interface ScorePoint {
  epoch: number;
  score: number;
  at?: number;
  runId?: string;
}

export interface ProgramSummary {
  id: string;
  /** Set when the program's saved state could not be read. The program is listed but cannot start a run. */
  problem?: string;
  name: string;
  objective: string;
  direction: Direction;
  /** The unit of the program's score, when its spec names one. */
  unit: string | null;
  createdAt: number;
  seed: ArtifactRef;
  head: FrontierHead | null;
  /** The head's score at each epoch it held it, oldest first. The first point is the verified seed. */
  history: ScorePoint[];
  /** The best elite's score on each island, in island order; null for an island with no elite. */
  islandBests: Array<number | null>;
  runCount: number;
  activeRunId: string | null;
}

export interface ProgramDetail extends ProgramSummary {
  spec: ProgramSpec;
  frontier: FrontierState | null;
  runs: RunSummary[];
}

interface EventBase {
  /** 1, 2, 3... within a run; the SSE `id`. */
  seq: number;
  at: number;
  runId: string;
}

export type SwarmEvent = EventBase &
  (
    /** `artifact` here and on `promoted` is the head's id. Runs recorded before it was kept have none. */
    | { type: "run-started"; programId: string; settings: RunSettings; epoch: number; artifact?: string }
    | { type: "wave-started"; wave: number; size: number; exploreTier: ModelTier }
    | { type: "trajectory-leased"; trajectoryId: string; wave: number; island: number; token: number; attempt: number; expiresAt: number; parent: ArtifactRef; brief?: Brief }
    | { type: "lease-expired"; trajectoryId: string; token: number }
    | { type: "lease-reclaimed"; trajectoryId: string; token: number; attempt: number }
    /** A worker scored its own copy on rung 0 before submitting. It decides nothing. */
    | { type: "self-check"; trajectoryId: string; pass: boolean; score?: number }
    | { type: "trajectory-submitted"; trajectoryId: string; candidate: ArtifactRef; changedPaths: string[] }
    | { type: "submission-rejected"; trajectoryId: string; reason: SubmissionRejection }
    | { type: "rung-passed"; trajectoryId: string; rung: Rung; score?: number }
    | { type: "rung-failed"; trajectoryId: string; rung: Rung; note?: string }
    | { type: "rung-pruned"; trajectoryId: string; rung: Rung | null; reason: PruneReason }
    | { type: "aspiration"; trajectoryId: string; score: number }
    | { type: "queued"; trajectoryId: string; position: number }
    | { type: "merged"; trajectoryId: string; clean: boolean; conflicts: string[] }
    /** `whole` when the candidate replaced the head as it stood, because the version merged onto the head did not make it. */
    | { type: "promoted"; trajectoryId: string; epoch: number; score: number; previousScore: number; artifact?: string; whole?: true }
    | { type: "elite-kept"; trajectoryId: string; island: number; score: number }
    | { type: "promotion-rejected"; trajectoryId: string; reason: PromotionRejection }
    | { type: "synthesis"; trajectoryIds: string[]; outcome: "queued" | "empty" | "failed" | "skipped"; detail?: string }
    | { type: "audit"; trajectoryId: string; pass: boolean; reason: string }
    | { type: "spend"; trajectoryId?: string; purpose: CascadePurpose; tier: ModelTier | null; model?: string; costUsd: number; runUsd: number; dayUsd: number }
    | { type: "cascade-escalated"; from: ModelTier; to: ModelTier; wave: number }
    | { type: "wave-ended"; wave: number; stats: WaveStats }
    | { type: "run-stopped"; reason: RunStopReason; detail?: string }
  );

export type SwarmEventType = SwarmEvent["type"];

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** An event before the service stamps its `seq`, `at` and `runId`. */
export type SwarmEventInput = DistributiveOmit<SwarmEvent, "seq" | "at" | "runId">;
