import { type AuditSpec, type Direction, type NicheSpec, type ProgramSpec, type RungSpec, type RunSettings, STRATEGIES, type Strategy, WORKER_KINDS, type WorkerKind } from "../../shared/swarm.js";

export class SpecError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("; "));
  }
}

export const DEFAULT_SETTINGS: Omit<RunSettings, "runCapUsd"> = {
  waves: 6,
  waveSize: 4,
  concurrency: 2,
  eta: 3,
  leaseMs: 120_000,
  maxAttempts: 2,
  stopAfterStagnantWaves: 10,
  migrateEvery: 3,
  cullEvery: 6,
  tabuTtlWaves: 8,
  tabuMaxEntries: 64,
};

type IntBounds = readonly [min: number, max: number];
const SETTING_BOUNDS: Record<Exclude<keyof RunSettings, "runCapUsd">, IntBounds> = {
  waves: [1, 500],
  waveSize: [1, 64],
  concurrency: [1, 8],
  eta: [2, 8],
  leaseMs: [1000, 3_600_000],
  maxAttempts: [1, 5],
  stopAfterStagnantWaves: [0, 500],
  migrateEvery: [1, 100],
  cullEvery: [1, 200],
  tabuTtlWaves: [1, 200],
  tabuMaxEntries: [1, 1000],
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A relative artifact path with no `..`, no leading slash and no empty parts, in its normal form. */
export function normalizeRelPath(raw: string): string | null {
  if (!raw || raw.includes("\0") || raw.startsWith("/") || raw.includes("\\")) return null;
  const parts = raw.split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length || parts.includes("..")) return null;
  return parts.join("/");
}

function intField(problems: string[], where: string, value: unknown, [min, max]: IntBounds): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    problems.push(`${where} must be a whole number from ${min} to ${max}`);
    return undefined;
  }
  return value;
}

/** Checks a partial run-settings object. Unknown keys are errors, so a typo cannot silently do nothing. */
export function parseRunSettings(raw: unknown, where = "run", problems: string[] = []): Partial<RunSettings> {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) {
    problems.push(`${where} must be an object`);
    return {};
  }
  const out: Partial<RunSettings> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "runCapUsd") {
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) problems.push(`${where}.runCapUsd must be a positive number`);
      else out.runCapUsd = value;
    } else if (Object.hasOwn(SETTING_BOUNDS, key)) {
      const k = key as keyof typeof SETTING_BOUNDS;
      const n = intField(problems, `${where}.${key}`, value, SETTING_BOUNDS[k]);
      if (n !== undefined) out[k] = n;
    } else problems.push(`${where}.${key} is not a run setting`);
  }
  return out;
}

export function resolveSettings(spec: ProgramSpec, overrides: unknown): RunSettings {
  const problems: string[] = [];
  const extra = parseRunSettings(overrides, "settings", problems);
  if (problems.length) throw new SpecError(problems);
  const merged: RunSettings = { ...DEFAULT_SETTINGS, ...spec.run, ...extra };
  if (merged.concurrency > merged.waveSize) merged.concurrency = merged.waveSize;
  return merged;
}

function parseRung(problems: string[], i: number, raw: unknown): RungSpec {
  const where = `rungs[${i}]`;
  if (!isRecord(raw)) {
    problems.push(`${where} must be an object with command and timeoutMs`);
    return { command: [], timeoutMs: 30_000 };
  }
  const command = Array.isArray(raw.command) && raw.command.length > 0 && raw.command.every((c) => typeof c === "string" && c.length > 0) ? (raw.command as string[]) : null;
  if (!command) problems.push(`${where}.command must be a non-empty list of strings`);
  const timeoutMs = raw.timeoutMs === undefined ? 30_000 : intField(problems, `${where}.timeoutMs`, raw.timeoutMs, [100, 600_000]);
  return { command: command ?? [], timeoutMs: timeoutMs ?? 30_000 };
}

function parseNiches(problems: string[], raw: unknown): NicheSpec[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 3) {
    problems.push("niches must be a list of at most 3 axes");
    return [];
  }
  const out: NicheSpec[] = [];
  let cells = 1;
  raw.forEach((n, i) => {
    const bins = isRecord(n) ? intField(problems, `niches[${i}].bins`, n.bins, [2, 16]) : undefined;
    if (!isRecord(n) || typeof n.metric !== "string" || !n.metric || typeof n.min !== "number" || typeof n.max !== "number" || !(n.min < n.max) || bins === undefined) {
      problems.push(`niches[${i}] needs a metric name, min < max and bins`);
      return;
    }
    cells *= bins;
    out.push({ metric: n.metric, min: n.min, max: n.max, bins });
  });
  if (cells > 64) problems.push("niches may define at most 64 cells in all");
  return out;
}

/** A list of distinct strings that `ok` accepts, trimmed. */
function parseWords(problems: string[], where: string, raw: unknown, max: number, ok: (word: string) => boolean, want: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const words = Array.isArray(raw) ? raw.map((w) => (typeof w === "string" ? w.trim() : "")) : [];
  if (!words.length || words.length > max || new Set(words).size !== words.length || !words.every((w) => w && ok(w))) problems.push(`${where} must list 1 to ${max} different ${want}`);
  return words;
}

export const DEFAULT_AUDIT_BYTES = 128 * 1024;

function parseAudit(problems: string[], raw: unknown): AuditSpec | null {
  if (raw === undefined || raw === false) return null;
  if (raw === true) return { maxBytes: DEFAULT_AUDIT_BYTES };
  if (!isRecord(raw)) {
    problems.push("audit must be true or an object like { maxBytes }");
    return null;
  }
  for (const key of Object.keys(raw)) if (key !== "maxBytes") problems.push(`audit.${key} is not an audit setting`);
  return { maxBytes: intField(problems, "audit.maxBytes", raw.maxBytes, [1024, 4 * 1024 * 1024]) ?? DEFAULT_AUDIT_BYTES };
}

/** Validates a program.json. Every problem is reported at once. */
export function parseProgramSpec(raw: unknown): ProgramSpec {
  const problems: string[] = [];
  if (!isRecord(raw)) throw new SpecError(["program.json must be an object"]);
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 80) problems.push("name must be 1 to 80 characters");
  const objective = typeof raw.objective === "string" ? raw.objective.trim() : "";
  if (!objective || objective.length > 4000) problems.push("objective must be 1 to 4000 characters");
  const direction: Direction | undefined = raw.direction === "maximize" || raw.direction === "minimize" ? raw.direction : undefined;
  if (!direction) problems.push(`direction must be "maximize" or "minimize"`);
  const worker = raw.worker === undefined ? "patch" : WORKER_KINDS.find((k) => k === raw.worker);
  if (!worker) problems.push(`worker must be ${WORKER_KINDS.map((k) => `"${k}"`).join(" or ")}`);
  const unit = raw.unit === undefined ? undefined : typeof raw.unit === "string" ? raw.unit.trim() : null;
  if (unit === null || (unit !== undefined && (!unit || unit.length > 24))) problems.push("unit must be 1 to 24 characters, such as ms or M cycles per list");
  if (raw.target !== undefined && (typeof raw.target !== "number" || !Number.isFinite(raw.target))) problems.push("target must be a number");
  if (!Array.isArray(raw.rungs) || raw.rungs.length !== 3) problems.push("rungs must list exactly three rungs: smoke, deterministic tests, full benchmark");
  const rungs = (Array.isArray(raw.rungs) && raw.rungs.length === 3 ? raw.rungs : [null, null, null]).map((r, i) => parseRung(problems, i, r)) as ProgramSpec["rungs"];
  const protectedPaths: string[] = [];
  if (raw.protectedPaths !== undefined && !Array.isArray(raw.protectedPaths)) problems.push("protectedPaths must be a list of paths");
  for (const p of Array.isArray(raw.protectedPaths) ? raw.protectedPaths : []) {
    const norm = typeof p === "string" ? normalizeRelPath(p) : null;
    if (norm) protectedPaths.push(norm);
    else problems.push(`protectedPaths entry ${JSON.stringify(p)} must be a relative path inside the artifact`);
  }
  const minImprovement = raw.minImprovement === undefined ? 0 : raw.minImprovement;
  if (typeof minImprovement !== "number" || !Number.isFinite(minImprovement) || minImprovement < 0 || minImprovement > 1) problems.push("minImprovement must be a number from 0 to 1");
  const audit = parseAudit(problems, raw.audit);
  const islands = intField(problems, "islands", raw.islands, [3, 5]) ?? 3;
  const slotsPerIsland = intField(problems, "slotsPerIsland", raw.slotsPerIsland, [1, 8]) ?? 4;
  const niches = parseNiches(problems, raw.niches);
  const strategies = parseWords(problems, "strategies", raw.strategies, STRATEGIES.length, (w) => STRATEGIES.includes(w as Strategy), `strategies out of ${STRATEGIES.join(", ")}`) ?? [...STRATEGIES];
  const angles = parseWords(problems, "angles", raw.angles, 16, (w) => w.length <= 200 && !/[\r\n]/.test(w), "angles, each one line of at most 200 characters") ?? [];
  const run = parseRunSettings(raw.run, "run", problems);
  if (problems.length) throw new SpecError(problems);
  return { name, objective, direction: direction!, worker: worker as WorkerKind, ...(unit ? { unit } : {}), ...(raw.target === undefined ? {} : { target: raw.target as number }), rungs, minImprovement: minImprovement as number, audit, protectedPaths, islands, slotsPerIsland, niches, strategies: strategies as Strategy[], angles, run };
}

export function slugify(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return slug || "program";
}
