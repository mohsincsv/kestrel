import type { SwarmSettings } from "../../shared/swarm.js";
import { readJson, writeJsonAtomic } from "./program-store.js";
import { SpecError } from "./spec.js";

export const DEFAULT_SWARM_SETTINGS: SwarmSettings = { allowUnjailed: false };

export function parseSwarmSettings(raw: unknown): SwarmSettings {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new SpecError(["settings must be an object"]);
  const problems: string[] = [];
  const out: SwarmSettings = { ...DEFAULT_SWARM_SETTINGS };
  for (const [key, value] of Object.entries(raw)) {
    if (key === "allowUnjailed") {
      if (typeof value !== "boolean") problems.push("allowUnjailed must be true or false");
      else out.allowUnjailed = value;
    } else problems.push(`${key} is not a swarm setting`);
  }
  if (problems.length) throw new SpecError(problems);
  return out;
}

/** The owner's switches, kept in a file so a restart cannot quietly turn one on or off. Unreadable means defaults, which are the safe side. */
export class SwarmSettingsStore {
  private current: SwarmSettings = DEFAULT_SWARM_SETTINGS;

  constructor(private readonly file: string) {
    try {
      const raw = readJson<unknown>(file);
      if (raw) this.current = parseSwarmSettings(raw);
    } catch (err) {
      console.error(`[swarm] settings not loaded, using the safe defaults: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  get(): SwarmSettings {
    return this.current;
  }

  set(raw: unknown): SwarmSettings {
    this.current = parseSwarmSettings(raw);
    writeJsonAtomic(this.file, this.current);
    return this.current;
  }
}
