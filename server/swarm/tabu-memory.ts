import type { Direction, Rung, TabuEntry, TabuReason } from "../../shared/swarm.js";
import { isBetter } from "./frontier-archive.js";

export type TabuVerdict = { verdict: "clear" } | { verdict: "tabu"; entry: TabuEntry } | { verdict: "aspiration"; entry: TabuEntry };

export interface TabuConfig {
  direction: Direction;
  ttlWaves: number;
  maxEntries: number;
}

/** A bounded memory of change sets that already failed, keyed by their fingerprint. */
export class TabuMemory {
  private entries = new Map<string, TabuEntry>();
  private wave = 0;
  private seenThisWave = new Set<string>();

  constructor(private readonly cfg: TabuConfig) {}

  /** Starts a wave: expired entries drop out and the in-wave duplicate set resets. */
  beginWave(wave: number): void {
    this.wave = wave;
    this.seenThisWave.clear();
    for (const [fp, e] of this.entries) if (e.expiresWave <= wave) this.entries.delete(fp);
  }

  add(fingerprint: string, reason: TabuReason, paths: string[], note: string, rung?: Rung): TabuEntry {
    this.entries.delete(fingerprint);
    const entry: TabuEntry = { fingerprint, reason, ...(rung === undefined ? {} : { rung }), paths, note: note.slice(0, 300), wave: this.wave, expiresWave: this.wave + this.cfg.ttlWaves, hits: 0 };
    this.entries.set(fingerprint, entry);
    while (this.entries.size > this.cfg.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    return entry;
  }

  /** False when another trajectory of this wave already submitted the same change set; the first claim wins. */
  claim(fingerprint: string): boolean {
    if (this.seenThisWave.has(fingerprint)) return false;
    this.seenThisWave.add(fingerprint);
    return true;
  }

  /**
   * Whether a change set may proceed. A tabu change still proceeds when its rung 0 score beats `bestKnown` (the aspiration rule);
   * without a rung 0 score it is simply tabu, so callers run rung 0 first and ask again with the score.
   */
  check(fingerprint: string, rung0Score?: number, bestKnown?: number): TabuVerdict {
    const entry = this.entries.get(fingerprint);
    if (!entry || entry.expiresWave <= this.wave) return { verdict: "clear" };
    if (rung0Score === undefined) entry.hits++;
    if (rung0Score !== undefined && bestKnown !== undefined && isBetter(this.cfg.direction, rung0Score, bestKnown)) return { verdict: "aspiration", entry };
    return { verdict: "tabu", entry };
  }

  has(fingerprint: string): boolean {
    const e = this.entries.get(fingerprint);
    return Boolean(e && e.expiresWave > this.wave);
  }

  /** The live entries, oldest first. */
  list(): TabuEntry[] {
    return [...this.entries.values()].filter((e) => e.expiresWave > this.wave);
  }
}
