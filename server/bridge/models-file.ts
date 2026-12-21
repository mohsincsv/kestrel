import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ModelTier } from "../../shared/types.js";
import { KESTREL_HOME } from "../engine/crew.js";

export type ProviderConfig = Parameters<ModelRuntime["registerProvider"]>[1];

export interface ModelsFile {
  tiers: Record<ModelTier, { provider: string; model: string }>;
  providers: Record<string, ProviderConfig>;
}

export const TIERS: readonly ModelTier[] = ["economy", "balanced", "frontier"];

/** The window `scripts/model-server.sh` gives llama-server (`--ctx-size`). */
const LOCAL_CONTEXT = 16384;

export const DEFAULT_MODEL: NonNullable<ProviderConfig["models"]>[number] = {
  id: "kestrel-local",
  name: "Local model",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: LOCAL_CONTEXT,
  maxTokens: 2048,
};

const LOCAL: ModelsFile["tiers"][ModelTier] = { provider: "kestrel-local", model: "kestrel-local" };

/** The tiers still on the stock local model, as a fresh install has them. The next account to connect takes them over. */
export const localTiers = (file: ModelsFile): ModelTier[] =>
  TIERS.filter((tier) => file.tiers[tier].provider === LOCAL.provider && file.tiers[tier].model === LOCAL.model);
const DEFAULT_MODELS: ModelsFile = {
  tiers: { economy: LOCAL, balanced: LOCAL, frontier: LOCAL },
  providers: {
    "kestrel-local": { baseUrl: "http://127.0.0.1:8080/v1", api: "openai-completions", apiKey: "none", models: [DEFAULT_MODEL] },
  },
};

/** `KESTREL_MODELS_FILE`, which must exist, else `~/.kestrel/models.json`, created with the defaults on first use. */
export function modelsFilePath(): string {
  const override = process.env.KESTREL_MODELS_FILE;
  const file = override || join(KESTREL_HOME, "models.json");
  if (!existsSync(file)) {
    if (override) throw new Error(`KESTREL_MODELS_FILE does not exist: ${file}`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(DEFAULT_MODELS, null, 2)}\n`);
  }
  return file;
}

export function readModelsFile(file = modelsFilePath()): ModelsFile {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<ModelsFile>;
  for (const tier of TIERS) {
    if (!parsed.tiers?.[tier]?.provider || !parsed.tiers[tier].model) throw new Error(`${file}: tiers.${tier} needs provider and model`);
  }
  // The stock local model ran with an 8K window until its prompt outgrew it; files from then still say 8192.
  for (const model of parsed.providers?.["kestrel-local"]?.models ?? []) {
    if (model.id === DEFAULT_MODEL.id && "contextWindow" in model && model.contextWindow === 8192) model.contextWindow = LOCAL_CONTEXT;
  }
  return { tiers: parsed.tiers!, providers: parsed.providers ?? {} };
}

/** Replaces the file in one step, with mode 600 because it can hold API keys. */
export function writeModelsFile(file: string, next: ModelsFile): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}
