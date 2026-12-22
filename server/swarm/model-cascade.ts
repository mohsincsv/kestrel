import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { type CascadeConfig, type CascadePurpose, CLAUDE_CODE, CLAUDE_TIERS, type Explorer, type LedgerLine, type ModelRef, type ModelSource, type RunSpend, type SpendSummary, type SwarmEventInput, type TierPrice } from "../../shared/swarm.js";
import type { ModelTier } from "../../shared/types.js";
import type { Clock } from "./clock.js";
import { type ModelUse, NO_USE } from "./cost-book.js";
import { appendJsonLine, ensureLineEnd, readJson, readJsonLines, writeJsonAtomic } from "./program-store.js";
import { SpecError } from "./spec.js";

export const TIER_LADDER: readonly ModelTier[] = ["economy", "balanced", "frontier"];
const PURPOSES: readonly CascadePurpose[] = ["explore", "audit", "synthesis"];

export class SpendCapError extends Error {
  constructor(
    readonly scope: "run" | "day",
    readonly capUsd: number,
    readonly wouldBeUsd: number,
    why?: string,
  ) {
    super(why ?? `this call could take the ${scope === "run" ? "run's" : "day's"} spend to $${wouldBeUsd.toFixed(4)}, past the $${capUsd} cap`);
  }
}

/** A model call that failed but may have been billed. `partial` is what the provider reported using before it stopped. */
export class ModelCallError extends Error {
  constructor(
    message: string,
    readonly partial?: { inputTokens: number; outputTokens: number; costUsd?: number },
  ) {
    super(message);
  }
}

/** No call can be answered until the owner does something or a plan's limit resets, so the run ends instead of failing worker after worker. */
export class ModelUnavailableError extends ModelCallError {
  constructor(message: string, partial = { inputTokens: 0, outputTokens: 0, costUsd: 0 }) {
    super(message, partial);
  }
}

/** Tokens added to every call's input estimate, for the wrapping a provider adds around a prompt. */
export const REQUEST_OVERHEAD_TOKENS = 2048;

const nonNegative = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

export const modelName = (m: ModelRef): string => `${m.provider}/${m.model}`;

export interface ModelRequest {
  /** Runs the call on this model and not the tier's. */
  model?: ModelRef;
  system?: string;
  prompt: string;
  maxTokens: number;
  signal?: AbortSignal;
}

export interface ModelReply {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** What the provider billed. Zero or absent for local and test models. */
  costUsd: number;
  model: string;
}

/** One completion on a tier. The real client goes through the bridge's providers; tests pass a mock. */
export interface ModelClient {
  complete(tier: ModelTier, req: ModelRequest): Promise<ModelReply>;
}

export const DEFAULT_CASCADE: CascadeConfig = {
  source: "connected",
  stagnationWaves: 2,
  rules: { explore: "economy", audit: "frontier", synthesis: "frontier" },
  perRunCapUsd: 2,
  dailyCapUsd: 10,
  maxOutputTokens: 16_384,
  prices: {
    economy: { inputPerMTok: 0.3, outputPerMTok: 1.2 },
    balanced: { inputPerMTok: 1.5, outputPerMTok: 7.5 },
    frontier: { inputPerMTok: 5, outputPerMTok: 25 },
  },
  explorers: [],
};

/** How many models may explore beside the tier's own. */
export const MAX_EXPLORERS = 4;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks a whole cascade config. Every problem is reported at once. */
export function parseCascadeConfig(raw: unknown): CascadeConfig {
  const problems: string[] = [];
  const r = isRecord(raw) ? raw : {};
  if (!isRecord(raw)) problems.push("the cascade config must be an object");
  const num = (name: string, v: unknown, min: number, max: number, int = false): number => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max || (int && !Number.isInteger(v))) problems.push(`${name} must be ${int ? "a whole number" : "a number"} from ${min} to ${max}`);
    return v as number;
  };
  const source = (r.source ?? "connected") as ModelSource;
  if (source !== "connected" && source !== CLAUDE_CODE) problems.push("source must be connected or claude-code");
  const stagnationWaves = num("stagnationWaves", r.stagnationWaves, 1, 50, true);
  const perRunCapUsd = num("perRunCapUsd", r.perRunCapUsd, 0, 100_000);
  const dailyCapUsd = num("dailyCapUsd", r.dailyCapUsd, 0, 1_000_000);
  if (perRunCapUsd > dailyCapUsd) problems.push("perRunCapUsd cannot exceed dailyCapUsd");
  const maxOutputTokens = num("maxOutputTokens", r.maxOutputTokens, 256, 32_768, true);
  const rules = {} as CascadeConfig["rules"];
  const rawRules = isRecord(r.rules) ? r.rules : {};
  for (const p of PURPOSES) {
    const tier = rawRules[p];
    if (!TIER_LADDER.includes(tier as ModelTier)) problems.push(`rules.${p} must be economy, balanced or frontier`);
    rules[p] = tier as ModelTier;
  }
  const prices = {} as CascadeConfig["prices"];
  const rawPrices = isRecord(r.prices) ? r.prices : {};
  for (const t of TIER_LADDER) {
    const p = isRecord(rawPrices[t]) ? (rawPrices[t] as Record<string, unknown>) : {};
    prices[t] = { inputPerMTok: num(`prices.${t}.inputPerMTok`, p.inputPerMTok, 0, 10_000), outputPerMTok: num(`prices.${t}.outputPerMTok`, p.outputPerMTok, 0, 10_000) };
  }
  const rawExplorers = r.explorers ?? [];
  if (!Array.isArray(rawExplorers) || rawExplorers.length > MAX_EXPLORERS) problems.push(`explorers must be a list of up to ${MAX_EXPLORERS} models`);
  const explorers = (Array.isArray(rawExplorers) ? rawExplorers : []).map((raw, i): Explorer => {
    const e = isRecord(raw) ? raw : {};
    const name = (key: "provider" | "model"): string => {
      const v = typeof e[key] === "string" ? e[key].trim() : "";
      if (!v || v.length > 200) problems.push(`explorers[${i}].${key} must be a name of up to 200 characters`);
      return v;
    };
    return { provider: name("provider"), model: name("model"), inputPerMTok: num(`explorers[${i}].inputPerMTok`, e.inputPerMTok, 0, 10_000), outputPerMTok: num(`explorers[${i}].outputPerMTok`, e.outputPerMTok, 0, 10_000) };
  });
  if (new Set(explorers.map(modelName)).size < explorers.length) problems.push("explorers names the same model twice");
  if (problems.length) throw new SpecError(problems);
  return { source, stagnationWaves, rules, perRunCapUsd, dailyCapUsd, maxOutputTokens, prices, explorers };
}

export class CascadeConfigStore {
  private current: CascadeConfig = DEFAULT_CASCADE;
  /** Why the saved config could not be read. While it is set, no run may start: the defaults are not the owner's caps. */
  problem: string | null = null;

  constructor(private readonly file: string) {
    try {
      const raw = readJson<unknown>(file);
      if (raw) this.current = parseCascadeConfig({ ...DEFAULT_CASCADE, ...(raw as object) });
    } catch (err) {
      this.problem = err instanceof Error ? err.message : String(err);
      console.error(`[swarm] cascade config not loaded: ${this.problem}`);
    }
  }

  get(): CascadeConfig {
    return this.current;
  }

  set(raw: unknown): CascadeConfig {
    this.current = parseCascadeConfig(raw);
    writeJsonAtomic(this.file, this.current);
    this.problem = null;
    return this.current;
  }
}

type LedgerEntry = LedgerLine;
const RECENT_LINES = 40;

interface Reservation {
  id: string;
  runId: string;
  day: string;
  usd: number;
}

/** Append-only spend record. A call reserves its upper-bound cost first and is refused when that could pass a cap. */
export class SpendLedger {
  private byDay = new Map<string, { usd: number; calls: number }>();
  private byRun = new Map<string, { usd: number; calls: number }>();
  /** Calls settled by this process only: a trajectory never outlives the process that runs it. */
  private byTrajectory = new Map<string, ModelUse>();
  private open = new Map<string, Reservation>();
  private recentLines: LedgerEntry[] = [];

  constructor(
    private readonly file: string,
    private readonly clock: Clock,
  ) {
    let skipped = 0;
    const isEntry = (v: unknown): v is LedgerEntry => typeof v === "object" && v !== null && nonNegative((v as LedgerEntry).costUsd) && typeof (v as LedgerEntry).day === "string" && typeof (v as LedgerEntry).runId === "string";
    const entries = readJsonLines(file, isEntry, (bad) => {
      skipped = bad;
    });
    for (const entry of entries) this.count(entry);
    this.recentLines = entries.slice(-RECENT_LINES);
    // A line that cannot be read hides what it cost, so each is charged as much as the dearest call on record, against today.
    if (skipped) this.count({ at: clock.now(), day: this.today(), runId: "unreadable-ledger-lines", costUsd: skipped * entries.reduce((m, e) => Math.max(m, e.costUsd), 0), reservedUsd: 0, status: "ok" } as unknown as LedgerEntry);
    if (existsSync(file)) ensureLineEnd(file);
  }

  /** The latest settled calls, newest first, for the owner's view of what was spent. */
  recent(limit = RECENT_LINES): LedgerEntry[] {
    return this.recentLines.slice(-limit).reverse();
  }

  private count(e: LedgerEntry): void {
    for (const [map, key] of [[this.byDay, e.day], [this.byRun, e.runId]] as const) {
      const cur = map.get(key) ?? { usd: 0, calls: 0 };
      map.set(key, { usd: cur.usd + e.costUsd, calls: cur.calls + 1 });
    }
  }

  today(): string {
    return new Date(this.clock.now()).toISOString().slice(0, 10);
  }

  private pending(pred: (r: Reservation) => boolean): number {
    let sum = 0;
    for (const r of this.open.values()) if (pred(r)) sum += r.usd;
    return sum;
  }

  runUsd(runId: string): number {
    return this.byRun.get(runId)?.usd ?? 0;
  }

  /** What the calls made for one trajectory came to. */
  useOf(trajectoryId: string): ModelUse {
    return this.byTrajectory.get(trajectoryId) ?? NO_USE;
  }

  dayUsd(day = this.today()): number {
    return this.byDay.get(day)?.usd ?? 0;
  }

  /** Throws SpendCapError when `usd` more, on top of what is spent and reserved, would pass a cap. Reserves nothing. */
  check(runId: string, usd: number, caps: { runCapUsd: number; dayCapUsd: number }): void {
    if (!nonNegative(usd)) throw new Error(`a reservation must be a finite, non-negative amount, not ${usd}`);
    const day = this.today();
    const runTotal = this.runUsd(runId) + this.pending((r) => r.runId === runId) + usd;
    if (runTotal > caps.runCapUsd) throw new SpendCapError("run", caps.runCapUsd, runTotal);
    const dayTotal = this.dayUsd(day) + this.pending((r) => r.day === day) + usd;
    if (dayTotal > caps.dayCapUsd) throw new SpendCapError("day", caps.dayCapUsd, dayTotal);
  }

  reserve(runId: string, usd: number, caps: { runCapUsd: number; dayCapUsd: number }): Reservation {
    this.check(runId, usd, caps);
    const day = this.today();
    const res = { id: randomBytes(4).toString("hex"), runId, day, usd };
    this.open.set(res.id, res);
    return res;
  }

  settle(res: Reservation, entry: Omit<LedgerEntry, "at" | "day" | "runId" | "reservedUsd" | "overrun" | "status"> & { status?: LedgerEntry["status"] }): LedgerEntry {
    this.open.delete(res.id);
    const full: LedgerEntry = { at: this.clock.now(), day: res.day, runId: res.runId, reservedUsd: res.usd, status: "ok", ...entry, ...(entry.costUsd > res.usd ? { overrun: true as const } : {}) };
    appendJsonLine(this.file, full);
    this.count(full);
    if (full.trajectoryId) {
      const u = this.useOf(full.trajectoryId);
      this.byTrajectory.set(full.trajectoryId, { calls: u.calls + 1, inputTokens: u.inputTokens + full.inputTokens, outputTokens: u.outputTokens + full.outputTokens, usd: u.usd + full.costUsd });
    }
    this.recentLines = [...this.recentLines, full].slice(-RECENT_LINES);
    return full;
  }

  summary(caps: (runId: string) => number, dayCapUsd: number, runIds: Iterable<string> = this.byRun.keys()): SpendSummary {
    const day = this.today();
    const runs: RunSpend[] = [...runIds].map((runId) => ({ runId, usd: this.runUsd(runId), capUsd: caps(runId), calls: this.byRun.get(runId)?.calls ?? 0 }));
    return { day, dayUsd: this.dayUsd(day), dayCapUsd, calls: this.byDay.get(day)?.calls ?? 0, runs };
  }
}

interface RunCascade {
  capUsd: number;
  tierIndex: number;
  stagnant: number;
  /** Set when a call billed more than it reserved. The known prices are wrong, so the run makes no more calls. */
  halted: boolean;
  /** The source and the extra explore models as they were when the run started, so an edit to the config never strands a worker. */
  source: ModelSource;
  explorers: Explorer[];
}

export interface CascadeDeps {
  client: ModelClient;
  ledger: SpendLedger;
  config: () => CascadeConfig;
  emit: (runId: string, event: SwarmEventInput) => void;
  /** The most that a tier's model, or a named one, lists per million tokens for a request of at most `inputTokens`. */
  listed?: (on: ModelTier | ModelRef, inputTokens: number) => TierPrice;
}

/** What a model call runs on, and the owner's price for it. */
interface CallTarget {
  tier: ModelTier;
  price: TierPrice;
  /** The model by name, when it is not the connected one its tier names. */
  model?: ModelRef;
  extra?: Explorer;
}

/** One reserved model call. Exactly one of its two settlements is called, once. */
export interface CallTicket {
  tier: ModelTier;
  /** The model to call, when it is not the connected one its tier names. */
  model?: ModelRef;
  /** The most output the call may produce, which its reservation covers. */
  maxTokens: number;
  succeed(reply: Pick<ModelReply, "inputTokens" | "outputTokens" | "costUsd" | "model">): void;
  /** Charges the call as failed: what an error reported using, or the whole reservation when it reported nothing. */
  fail(err: unknown): void;
}

/** Routes each model call by purpose, escalates exploration on stagnation, and keeps every call inside the spend caps. */
export class ModelCascade {
  private runs = new Map<string, RunCascade>();

  constructor(private readonly deps: CascadeDeps) {}

  beginRun(runId: string, runCapUsd?: number): void {
    const cfg = this.deps.config();
    this.runs.set(runId, { capUsd: Math.min(runCapUsd ?? Infinity, cfg.perRunCapUsd), tierIndex: TIER_LADDER.indexOf(cfg.rules.explore), stagnant: 0, halted: false, source: cfg.source, explorers: cfg.explorers });
  }

  exploreTier(runId: string): ModelTier {
    return TIER_LADDER[this.runs.get(runId)?.tierIndex ?? TIER_LADDER.indexOf(this.deps.config().rules.explore)];
  }

  /** The models that explore in this run beside its tier's own. */
  explorersOf(runId: string): readonly Explorer[] {
    return this.runs.get(runId)?.explorers ?? [];
  }

  /** What each tier runs on in this run, when that is not what Settings connects it to. */
  private named(runId: string, tier: ModelTier): ModelRef | undefined {
    return (this.runs.get(runId)?.source ?? this.deps.config().source) === CLAUDE_CODE ? CLAUDE_TIERS[tier] : undefined;
  }

  /** What a call runs on: its purpose's tier, or one of the run's extra explore models at that model's own price. */
  private target(runId: string, purpose: CascadePurpose, model?: ModelRef): CallTarget {
    const tier = this.tierFor(runId, purpose);
    if (!model) return { tier, price: this.deps.config().prices[tier], model: this.named(runId, tier) };
    const extra = purpose === "explore" ? this.explorersOf(runId).find((e) => modelName(e) === modelName(model)) : undefined;
    if (!extra) throw new Error(`${modelName(model)} is not one of this run's explore models`);
    return { tier, price: extra, model: { provider: extra.provider, model: extra.model }, extra };
  }

  capFor(runId: string): number {
    return this.runs.get(runId)?.capUsd ?? this.deps.config().perRunCapUsd;
  }

  /** Counts a wave toward stagnation and, after `stagnationWaves` in a row without a promotion, moves exploration up one tier. */
  onWaveEnd(runId: string, wave: number, promoted: boolean): ModelTier | null {
    const state = this.runs.get(runId);
    if (!state) return null;
    state.stagnant = promoted ? 0 : state.stagnant + 1;
    if (state.stagnant < this.deps.config().stagnationWaves || state.tierIndex >= TIER_LADDER.length - 1) return null;
    const from = TIER_LADDER[state.tierIndex];
    state.tierIndex++;
    state.stagnant = 0;
    this.deps.emit(runId, { type: "cascade-escalated", from, to: TIER_LADDER[state.tierIndex], wave });
    return TIER_LADDER[state.tierIndex];
  }

  tierFor(runId: string, purpose: CascadePurpose): ModelTier {
    return purpose === "explore" ? this.exploreTier(runId) : this.deps.config().rules[purpose];
  }

  /** The most output tokens a call may reserve, whatever its caller asks for. */
  outputLimit(): number {
    return this.deps.config().maxOutputTokens;
  }

  /** The cost bound of a call that sends at most `inputBytes` and may produce `maxTokens`: at the owner's price, or the model's listed one where that is higher. */
  private upperBound({ tier, price, model }: CallTarget, inputBytes: number, maxTokens: number): number {
    const inputTokens = inputBytes + REQUEST_OVERHEAD_TOKENS;
    const listed = this.deps.listed?.(model ?? tier, inputTokens) ?? price;
    return (inputTokens * Math.max(price.inputPerMTok, listed.inputPerMTok) + maxTokens * Math.max(price.outputPerMTok, listed.outputPerMTok)) / 1_000_000;
  }

  /** Throws SpendCapError when a call of this size could not be afforded now, without reserving anything. */
  assertAffordable(runId: string, purpose: CascadePurpose, call: { inputBytes: number; maxTokens: number; model?: ModelRef }): void {
    const state = this.runs.get(runId);
    if (state?.halted) throw this.haltedError(runId, state);
    const cfg = this.deps.config();
    this.deps.ledger.check(runId, this.upperBound(this.target(runId, purpose, call.model), call.inputBytes, call.maxTokens), { runCapUsd: this.capFor(runId), dayCapUsd: cfg.dailyCapUsd });
  }

  private haltedError(runId: string, state: RunCascade): SpendCapError {
    return new SpendCapError("run", state.capUsd, this.deps.ledger.runUsd(runId), "this run is halted: a model call billed more than it reserved, so its real price is above both the price table and the one its provider lists");
  }

  /**
   * Reserves the upper bound of one model call before it is made, and returns the ticket that settles it. Throws SpendCapError,
   * without a call being made, when the call could take spend past a cap. The bound is an upper one: input tokens never exceed
   * the request's UTF-8 bytes (plus a fixed overhead) and output is capped by `maxTokens`, at most the cascade's own limit.
   * A call that bills more than it reserved is recorded as billed, flagged, and stops the run's model calls.
   */
  beginCall(runId: string, purpose: CascadePurpose, call: { inputBytes: number; maxTokens?: number; trajectoryId?: string; model?: ModelRef }): CallTicket {
    const cfg = this.deps.config();
    const state = this.runs.get(runId);
    if (state?.halted) throw this.haltedError(runId, state);
    const target = this.target(runId, purpose, call.model);
    const { tier, price, extra } = target;
    /** The tier as the record names it: an extra model belongs to none. */
    const on = extra ? null : tier;
    const maxTokens = Math.min(call.maxTokens ?? cfg.maxOutputTokens, cfg.maxOutputTokens);
    const { ledger } = this.deps;
    const res = ledger.reserve(runId, this.upperBound(target, call.inputBytes, maxTokens), { runCapUsd: this.capFor(runId), dayCapUsd: cfg.dailyCapUsd });
    const table = (inTok: number, outTok: number) => (inTok * price.inputPerMTok + outTok * price.outputPerMTok) / 1_000_000;
    let settled = false;
    const owner = call.trajectoryId ? { trajectoryId: call.trajectoryId } : {};
    const record = (entry: Parameters<SpendLedger["settle"]>[1]) => {
      if (settled) throw new Error("a call settles once");
      settled = true;
      const written = ledger.settle(res, { ...entry, ...owner });
      if (written.overrun && state) state.halted = true;
      this.deps.emit(runId, { type: "spend", ...owner, purpose, tier: on, ...(extra ? { model: modelName(extra) } : {}), costUsd: written.costUsd, runUsd: ledger.runUsd(runId), dayUsd: ledger.dayUsd() });
    };
    return {
      tier,
      ...(target.model ? { model: target.model } : {}),
      maxTokens,
      succeed: (reply) => {
        if (!nonNegative(reply.inputTokens) || !nonNegative(reply.outputTokens) || !nonNegative(reply.costUsd)) {
          record({ purpose, tier: on, model: String(reply.model), inputTokens: 0, outputTokens: 0, costUsd: res.usd, priced: "reservation", status: "failed" });
          throw new ModelCallError("the model reported an unusable token count or cost, so the call was charged at its reservation");
        }
        const costUsd = reply.costUsd > 0 ? reply.costUsd : table(reply.inputTokens, reply.outputTokens);
        record({ purpose, tier: on, model: reply.model, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens, costUsd, priced: reply.costUsd > 0 ? "provider" : "table" });
      },
      fail: (err) => {
        const partial = err instanceof ModelCallError ? err.partial : undefined;
        const usable = partial && nonNegative(partial.inputTokens) && nonNegative(partial.outputTokens);
        const provider = usable && nonNegative(partial.costUsd) && partial.costUsd > 0;
        const cost = usable ? (provider ? partial.costUsd! : table(partial.inputTokens, partial.outputTokens)) : res.usd;
        record({ purpose, tier: on, model: target.model?.model ?? "unknown", inputTokens: usable ? partial.inputTokens : 0, outputTokens: usable ? partial.outputTokens : 0, costUsd: cost, priced: usable ? (provider ? "provider" : "table") : "reservation", status: "failed" });
      },
    };
  }

  /**
   * One model call. Throws SpendCapError, without calling the model, when the call could take spend past a cap. A call that
   * errors or is aborted is charged what it reported using, or its whole reservation when it reported nothing.
   */
  async complete(runId: string, purpose: CascadePurpose, call: Omit<ModelRequest, "maxTokens"> & { maxTokens?: number; trajectoryId?: string }): Promise<ModelReply & { tier: ModelTier }> {
    const { trajectoryId, ...req } = call;
    const ticket = this.beginCall(runId, purpose, { inputBytes: Buffer.byteLength(req.system ?? "") + Buffer.byteLength(req.prompt), maxTokens: req.maxTokens, trajectoryId, model: req.model });
    let reply: ModelReply;
    try {
      reply = await this.deps.client.complete(ticket.tier, { ...req, model: ticket.model, maxTokens: ticket.maxTokens });
    } catch (err) {
      ticket.fail(err);
      throw err;
    }
    ticket.succeed(reply);
    return { ...reply, tier: ticket.tier };
  }
}
