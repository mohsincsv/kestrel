import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { TRIGGER_NAME } from "../../../shared/triggers.js";

// A trigger on disk: <workspace>/.kestrel/agents/<agentId>/triggers/<name>/ holding
// TRIGGER.md (when it runs, its budget) and check.js. Bad frontmatter could be clamped and ignored; Kestrel refuses
// the whole trigger with a reason instead, so a typo never leaves a trigger half-running.

export type TriggerEventType = "tick" | "message";

/** When a trigger runs and how often it may wake its agent, read from TRIGGER.md. */
export interface TriggerMeta {
  /** Always holds `tick` when `everyMs` is set. */
  on: TriggerEventType[];
  /** 0 when the trigger never ticks; otherwise at least MIN_EVERY_MS. */
  everyMs: number;
  enabled: boolean;
  /** Whether the agent's own channel posts reach its check. */
  includeSelf: boolean;
  maxWakesPerHour: number;
  description: string;
}

export interface TriggerDefinition extends TriggerMeta {
  agentId: string;
  name: string;
  checkFile: string;
  /** Changes whenever TRIGGER.md or check.js is edited: the check is re-imported and its error streak resets. */
  version: string;
}

/** What discovery found in one trigger folder: a definition to run, or the reason it was refused. */
export type TriggerEntry = { ok: true; def: TriggerDefinition } | { ok: false; agentId: string; name: string; version: string; reason: string };

export const MIN_EVERY_MS = 60_000;
export const MAX_WAKES_PER_HOUR = 20;
const DEFAULT_WAKES_PER_HOUR = 6;
const FIELDS = ["on", "every", "enabled", "include_self", "max_wakes_per_hour", "description"] as const;
type Field = (typeof FIELDS)[number];
const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

const DOUBLE_QUOTED = /^"(?:[^"\\]|\\.)*"$/;

/** A value without one pair of surrounding quotes; a double-quoted value is read as JSON, so `\"` stays a quote. */
function unquote(v: string): string {
  if (DOUBLE_QUOTED.test(v)) {
    try {
      return JSON.parse(v) as string;
    } catch {
      return v.slice(1, -1);
    }
  }
  return v.replace(/^'(.*)'$/, "$1");
}

/** A raw value without its trailing ` # comment`. A `#` inside quotes belongs to the value. */
function stripComment(raw: string): string {
  const quoted = /^("(?:[^"\\]|\\.)*"|'[^']*')(?:\s+#.*)?$/.exec(raw);
  return quoted ? quoted[1] : raw.replace(/\s+#.*$/, "").trim();
}

function parseBool(field: Field, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  if (raw === "true" || raw === "false") return raw === "true";
  throw new Error(`${field} must be true or false (got "${raw}")`);
}

const FRONTMATTER = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/;
const NO_FRONTMATTER = "TRIGGER.md has no frontmatter: it must start with a --- line, then the fields, then ---";

/** The raw `key: value` lines between the leading `---` and the next one. */
function frontmatter(text: string): Map<Field, string> {
  const body = FRONTMATTER.exec(text)?.[2];
  if (body === undefined) throw new Error(NO_FRONTMATTER);
  const fields = new Map<Field, string>();
  for (const [i, line] of body.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const kv = /^([a-z_]+):\s*(.*)$/.exec(trimmed);
    if (!kv) throw new Error(`frontmatter line ${i + 1} is not "field: value"`);
    const key = kv[1] as Field;
    if (!FIELDS.includes(key)) throw new Error(`unknown field "${kv[1]}" (the fields are ${FIELDS.join(", ")})`);
    if (fields.has(key)) throw new Error(`${key} is set twice`);
    fields.set(key, stripComment(kv[2].trim()));
  }
  return fields;
}

/** Parses TRIGGER.md, or throws an Error whose message says what to fix. */
export function parseTriggerMeta(text: string): TriggerMeta {
  const f = frontmatter(text);
  const rawOn = f.get("on");
  const on = (rawOn === undefined ? [] : rawOn.startsWith("[") ? rawOn.replace(/^\[|\]$/g, "").split(",") : [rawOn]).map((v) => unquote(v.trim())).filter(Boolean);
  const unknown = on.find((v) => v !== "tick" && v !== "message");
  if (unknown) throw new Error(`on can only hold tick and message (got "${unknown}")`);

  const rawEvery = f.get("every");
  let everyMs = 0;
  if (rawEvery !== undefined) {
    const m = /^(\d+)\s*([smhd])$/.exec(unquote(rawEvery));
    if (!m) throw new Error(`every must look like 90s, 15m, 1h or 1d (got "${rawEvery}")`);
    everyMs = Number(m[1]) * UNIT_MS[m[2]];
    if (everyMs < MIN_EVERY_MS) throw new Error(`every is ${rawEvery}; the shortest is 60s`);
  }
  if (!everyMs && on.includes("tick")) throw new Error("on: tick needs every, to say how often");
  if (!everyMs && !on.length) throw new Error("TRIGGER.md says neither when to run (on) nor how often (every)");

  const rawMax = f.get("max_wakes_per_hour");
  const maxWakesPerHour = rawMax === undefined ? DEFAULT_WAKES_PER_HOUR : Number(unquote(rawMax));
  if (!Number.isInteger(maxWakesPerHour) || maxWakesPerHour < 0 || maxWakesPerHour > MAX_WAKES_PER_HOUR) {
    throw new Error(`max_wakes_per_hour must be a whole number from 0 to ${MAX_WAKES_PER_HOUR} (got "${rawMax}")`);
  }
  const events = new Set<TriggerEventType>(on as TriggerEventType[]);
  if (everyMs) events.add("tick");
  return {
    on: [...events],
    everyMs,
    enabled: parseBool("enabled", f.get("enabled"), true),
    includeSelf: parseBool("include_self", f.get("include_self"), false),
    maxWakesPerHour,
    description: unquote(f.get("description") ?? ""),
  };
}

/** TRIGGER.md with `enabled` set, every other line kept as written. Throws when the file has no frontmatter. */
export function withEnabled(text: string, enabled: boolean): string {
  const block = FRONTMATTER.exec(text);
  if (!block) throw new Error(NO_FRONTMATTER);
  const lines = block[2].split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s*enabled\s*:/.test(l));
  if (at >= 0) lines[at] = `enabled: ${enabled}`;
  else lines.push(`enabled: ${enabled}`);
  return `${block[1]}${lines.join("\n")}${block[3]}${text.slice(block[0].length)}`;
}

function dirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

const mtime = (file: string): number | null => {
  try {
    return Math.round(statSync(file).mtimeMs);
  } catch {
    return null;
  }
};

/** Every trigger folder in a workspace, in agent then name order. `crew` holds the roster ids a trigger may belong to. */
export function discoverTriggers(workspacePath: string, crew: ReadonlySet<string>): TriggerEntry[] {
  const root = join(workspacePath, ".kestrel", "agents");
  const entries: TriggerEntry[] = [];
  for (const agentId of dirs(root)) {
    for (const name of dirs(join(root, agentId, "triggers"))) {
      const dir = join(root, agentId, "triggers", name);
      const metaFile = join(dir, "TRIGGER.md");
      const checkFile = join(dir, "check.js");
      const [metaAt, checkAt] = [mtime(metaFile), mtime(checkFile)];
      const version = `${metaAt ?? "none"}-${checkAt ?? "none"}`;
      const refuse = (reason: string): TriggerEntry => ({ ok: false, agentId, name, version, reason });
      if (!TRIGGER_NAME.test(name)) entries.push(refuse(`"${name}" is not a trigger name (lowercase letters, digits and hyphens, at most 80)`));
      else if (!crew.has(agentId)) entries.push(refuse(`${agentId} is not on the crew`));
      else if (metaAt === null) entries.push(refuse("the folder has no TRIGGER.md"));
      else if (checkAt === null) entries.push(refuse("the folder has no check.js"));
      else {
        try {
          entries.push({ ok: true, def: { agentId, name, checkFile, version, ...parseTriggerMeta(readFileSync(metaFile, "utf8")) } });
        } catch (err) {
          entries.push(refuse(err instanceof Error ? err.message : String(err)));
        }
      }
    }
  }
  return entries;
}
