import type { ArtifactRef, Direction, Elite, FrontierHead, FrontierState, Island, Metrics, NicheSpec } from "../../shared/swarm.js";

export class StaleEpochError extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`frontier is at epoch ${actual}, but the write was made against epoch ${expected}`);
  }
}

export class NotAnImprovementError extends Error {}

export interface ArchiveConfig {
  direction: Direction;
  islands: number;
  slotsPerIsland: number;
  niches: NicheSpec[];
}

export interface PromotionInput {
  artifact: ArtifactRef;
  score: number;
  /** The score this promotion was judged against: the head measured again beside the candidate. Defaults to the head's recorded score. */
  over?: number;
  metrics: Metrics;
  island: number;
  parent?: string;
  runId?: string;
  wave?: number;
}

export const isBetter = (direction: Direction, a: number, b: number): boolean => (direction === "maximize" ? a > b : a < b);

/** How much better `score` is than `reference`, as a share of the reference. Below zero when it is worse. */
export const relativeGain = (direction: Direction, score: number, reference: number): number =>
  score === reference ? 0 : ((direction === "maximize" ? 1 : -1) * (score - reference)) / Math.abs(reference);

/** The cell a metrics vector falls in, or undefined when a niche metric is missing. */
export function nicheKey(niches: readonly NicheSpec[], metrics: Metrics): string | undefined {
  if (!niches.length) return undefined;
  const parts: string[] = [];
  for (const n of niches) {
    const v = metrics[n.metric];
    if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
    const bin = Math.min(n.bins - 1, Math.max(0, Math.floor(((v - n.min) / (n.max - n.min)) * n.bins)));
    parts.push(`${n.metric}:${bin}`);
  }
  return parts.join("|");
}

/**
 * How elites live and move across a program's islands: bounded slots per island, optional MAP-Elites niches, ring
 * migration of each island's best, culling of the island furthest behind the head, and parent choice. Pure rules over
 * an island list; the FrontierArchive owns the state, its epoch and its persistence.
 */
export class IslandPool {
  constructor(private readonly cfg: ArchiveConfig) {}

  static empty(count: number): Island[] {
    return Array.from({ length: count }, (_, index) => ({ index, elites: [], niches: [] }));
  }

  private better(a: number, b: number): boolean {
    return isBetter(this.cfg.direction, a, b);
  }

  private rank(island: Island, elite: Elite): boolean {
    const same = island.elites.findIndex((e) => e.artifact.id === elite.artifact.id);
    if (same >= 0) {
      if (!this.better(elite.score, island.elites[same].score)) return false;
      island.elites.splice(same, 1);
    }
    island.elites.push(elite);
    island.elites.sort((a, b) => (a.score === b.score ? a.epoch - b.epoch : this.better(a.score, b.score) ? -1 : 1));
    island.elites.splice(this.cfg.slotsPerIsland);
    return island.elites.includes(elite);
  }

  /**
   * Places `elite` on `island`: among its best `slotsPerIsland`, unless `cellOnly`, and in its niche cell when it is the best
   * there. False when it earned neither.
   */
  insert(island: Island, elite: Elite, cellOnly = false): boolean {
    const niche = nicheKey(this.cfg.niches, elite.metrics);
    const placed: Elite = niche ? { ...elite, niche } : elite;
    const ranked = !cellOnly && this.rank(island, placed);
    if (!niche) return ranked;
    const cell = island.niches.find((n) => n.key === niche);
    if (!cell) island.niches.push({ key: niche, elite: placed });
    else if (this.better(placed.score, cell.elite.score)) cell.elite = placed;
    else return ranked;
    return true;
  }

  /** Copies each island's best elite onto the next island in the ring. Returns how many copies landed. */
  migrate(islands: Island[]): number {
    let moved = 0;
    const bests = islands.map((i) => i.elites[0]).filter((e): e is Elite => Boolean(e));
    for (const best of bests) {
      const target = islands[(best.island + 1) % islands.length];
      if (target.elites.some((e) => e.artifact.id === best.artifact.id)) continue;
      this.insert(target, { ...best, island: target.index });
      moved++;
    }
    return moved;
  }

  /** Resets the island whose best elite is furthest behind the head to a copy of the head. Returns its index, or null when no island is strictly behind. */
  cull(islands: Island[], head: FrontierHead): number | null {
    let worst: Island | null = null;
    for (const island of islands) {
      const best = island.elites[0];
      if (!best || !this.better(head.score, best.score)) continue;
      if (!worst || this.better(worst.elites[0].score, best.score) || (worst.elites[0].score === best.score && island.index > worst.index)) worst = island;
    }
    if (!worst) return null;
    worst.elites = [];
    worst.niches = [];
    this.insert(worst, { artifact: head.artifact, score: head.score, metrics: head.metrics, epoch: head.epoch, island: worst.index });
    return worst.index;
  }

  /** Picks a parent from `island`: usually rank-weighted toward its best, sometimes a random niche cell. */
  selectParent(islands: Island[], head: FrontierHead, island: number, rng: () => number): Elite {
    const isl = islands[island];
    if (!isl?.elites.length) return { ...head, island };
    if (isl.niches.length > 1 && rng() < 1 / 3) return isl.niches[Math.floor(rng() * isl.niches.length)].elite;
    const n = isl.elites.length;
    let pick = rng() * ((n * (n + 1)) / 2);
    for (let i = 0; i < n; i++) {
      pick -= n - i;
      if (pick < 0) return isl.elites[i];
    }
    return isl.elites[0];
  }
}

/**
 * The verified best (head) plus the island pool, versioned by epoch. Every write names the epoch it was verified against
 * and is refused with StaleEpochError, changing nothing, when the archive has moved on. Only the promotion queue holds
 * a write handle.
 */
export class FrontierArchive {
  private state: FrontierState;
  private readonly pool: IslandPool;

  private constructor(
    private readonly cfg: ArchiveConfig,
    state: FrontierState,
    private readonly persist: (state: FrontierState) => void,
  ) {
    this.state = state;
    this.pool = new IslandPool(cfg);
  }

  /** A new archive at epoch 1 whose head, and one elite on every island, is the verified seed. */
  static seed(cfg: ArchiveConfig, head: { artifact: ArtifactRef; score: number; metrics: Metrics }, persist: (s: FrontierState) => void): FrontierArchive {
    const islands = IslandPool.empty(cfg.islands);
    const state: FrontierState = { epoch: 1, head: { ...head, epoch: 1 }, islands };
    const archive = new FrontierArchive(cfg, state, persist);
    for (const island of islands) archive.pool.insert(island, { ...head, epoch: 1, island: island.index });
    persist(state);
    return archive;
  }

  static restore(cfg: ArchiveConfig, state: FrontierState, persist: (s: FrontierState) => void): FrontierArchive {
    return new FrontierArchive(cfg, structuredClone(state), persist);
  }

  get epoch(): number {
    return this.state.epoch;
  }

  get head(): FrontierHead {
    return this.state.head;
  }

  snapshot(): FrontierState {
    return structuredClone(this.state);
  }

  better(a: number, b: number): boolean {
    return isBetter(this.cfg.direction, a, b);
  }

  /** How much of the niche grid the islands fill between them, or undefined for a program without niches. */
  nicheFill(): { filled: number; total: number } | undefined {
    if (!this.cfg.niches.length) return undefined;
    const filled = new Set(this.state.islands.flatMap((i) => i.niches.map((n) => n.key)));
    return { filled: filled.size, total: this.cfg.niches.reduce((cells, n) => cells * n.bins, 1) };
  }

  private write(expectedEpoch: number, change: (next: FrontierState) => boolean): boolean {
    if (expectedEpoch !== this.state.epoch) throw new StaleEpochError(expectedEpoch, this.state.epoch);
    const next = structuredClone(this.state);
    if (!change(next)) return false;
    next.epoch += 1;
    this.persist(next);
    this.state = next;
    return true;
  }

  /** Makes `input` the head. It must beat the current head. */
  promote(expectedEpoch: number, input: PromotionInput): FrontierHead {
    if (expectedEpoch !== this.state.epoch) throw new StaleEpochError(expectedEpoch, this.state.epoch);
    const bar = input.over ?? this.state.head.score;
    if (!this.better(input.score, bar)) throw new NotAnImprovementError(`score ${input.score} does not beat the head's ${bar}`);
    this.write(expectedEpoch, (next) => {
      const epoch = next.epoch + 1;
      next.head = { artifact: input.artifact, score: input.score, metrics: input.metrics, epoch };
      const island = next.islands[input.island] ?? next.islands[0];
      const elite: Elite = { artifact: input.artifact, score: input.score, metrics: input.metrics, epoch, island: island.index, parent: input.parent, runId: input.runId, wave: input.wave };
      this.pool.insert(island, elite);
      return true;
    });
    return this.state.head;
  }

  /**
   * Gives a verified design that did not become the head a place on its own island. False, writing nothing, when the island
   * already holds better ones. `climbed` says it beats the design it was made from: without that it can only fill a niche cell,
   * so copies that tie cannot crowd out designs that differ.
   */
  keep(expectedEpoch: number, input: Omit<PromotionInput, "over">, climbed: boolean): boolean {
    return this.write(expectedEpoch, (next) => {
      const island = next.islands[input.island] ?? next.islands[0];
      return this.pool.insert(island, { ...input, epoch: next.epoch + 1, island: island.index }, !climbed);
    });
  }

  /** The elite `artifactId` is on `island`, ranked or in a niche cell. */
  elite(island: number, artifactId: string): Elite | undefined {
    const isl = this.state.islands[island];
    return isl?.elites.find((e) => e.artifact.id === artifactId) ?? isl?.niches.find((n) => n.elite.artifact.id === artifactId)?.elite;
  }

  /** Copies each island's best elite onto the next island in the ring. Returns how many copies landed. */
  migrate(expectedEpoch: number): number {
    let moved = 0;
    this.write(expectedEpoch, (next) => (moved = this.pool.migrate(next.islands)) > 0);
    return moved;
  }

  /** Resets the island with the weakest best elite to a copy of the head. Returns its index, or null when no island is strictly behind. */
  cull(expectedEpoch: number): number | null {
    let culled: number | null = null;
    this.write(expectedEpoch, (next) => (culled = this.pool.cull(next.islands, next.head)) !== null);
    return culled;
  }

  /** Picks a parent from `island`: usually rank-weighted toward its best, sometimes a random niche cell. */
  selectParent(island: number, rng: () => number): Elite {
    return this.pool.selectParent(this.state.islands, this.state.head, island, rng);
  }
}
