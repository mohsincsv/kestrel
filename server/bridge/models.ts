import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { TierPrice } from "../../shared/swarm.js";
import type { ModelTier, SessionRecord } from "../../shared/types.js";
import { KESTREL_HOME } from "../engine/crew.js";
import { type ModelsFile, modelsFilePath, readModelsFile, TIERS, writeModelsFile } from "./models-file.js";

/** A runtime with a file's providers registered, and each tier resolved to a model on it. */
export interface ResolvedModels {
  runtime: ModelRuntime;
  forTier(tier: ModelTier): Model<Api>;
}

export interface Models extends ResolvedModels {
  /** The models.json the bridge reads and writes. */
  readonly path: string;
  /** Its contents as last loaded or saved. */
  file(): ModelsFile;
  /** pi's own providers, which a tier can name without an entry in `providers`. */
  builtins(): ReadonlySet<string>;
  /** `next` on a fresh runtime of its own, every tier resolved; throws naming the first tier that does not resolve. */
  check(next: ModelsFile): Promise<ResolvedModels>;
  /**
   * Applies `change` to models.json as it is on disk now (hand edits included), checks the result, writes it, and moves
   * the live runtime onto it. Providers are re-registered in place, so sessions keep the runtime they were created with,
   * and `forTier` answers from the new file. Changes run one at a time. Live sessions switch model when the pool syncs them.
   * A change that returns the file it was given leaves everything as it is.
   */
  update(change: (file: ModelsFile) => ModelsFile): Promise<void>;
}

function createRuntime(): Promise<ModelRuntime> {
  const piDir = join(KESTREL_HOME, "pi");
  mkdirSync(piDir, { recursive: true });
  return ModelRuntime.create({ authPath: join(piDir, "auth.json"), modelsPath: join(piDir, "models.json") });
}

function resolveTiers(runtime: ModelRuntime, file: ModelsFile): Record<ModelTier, Model<Api>> {
  const byTier = {} as Record<ModelTier, Model<Api>>;
  for (const tier of TIERS) {
    const { provider, model } = file.tiers[tier];
    const resolved = runtime.getModel(provider, model);
    if (!resolved) throw new Error(`models.json: tier ${tier} names ${provider}/${model}, which no provider offers`);
    byTier[tier] = resolved;
  }
  return byTier;
}

/** Loads models.json, registers its providers and resolves every tier up front so a bad file fails at startup. */
export async function loadModels(): Promise<Models> {
  const path = modelsFilePath();
  let current = readModelsFile(path);
  const runtime = await createRuntime();
  const builtins = new Set(runtime.getProviders().map((p) => p.id));
  for (const [name, config] of Object.entries(current.providers)) runtime.registerProvider(name, config);
  let byTier = resolveTiers(runtime, current);

  async function check(next: ModelsFile): Promise<ResolvedModels> {
    const scratch = await createRuntime();
    for (const [name, config] of Object.entries(next.providers)) scratch.registerProvider(name, config);
    const resolved = resolveTiers(scratch, next);
    return { runtime: scratch, forTier: (tier) => resolved[tier] };
  }

  let updating: Promise<unknown> = Promise.resolve();
  return {
    runtime,
    path,
    forTier: (tier) => byTier[tier],
    file: () => current,
    builtins: () => builtins,
    check,
    update(change) {
      const done = updating.then(async () => {
        const onDisk = readModelsFile(path);
        const next = change(onDisk);
        if (next === onDisk) return;
        await check(next);
        writeModelsFile(path, next);
        for (const name of new Set([...Object.keys(current.providers), ...Object.keys(next.providers)])) runtime.unregisterProvider(name);
        for (const [name, config] of Object.entries(next.providers)) runtime.registerProvider(name, config);
        byTier = resolveTiers(runtime, next);
        current = next;
      });
      updating = done.catch(() => {});
      return done;
    },
  };
}

/** A model by name on the live runtime, which is how one that belongs to no tier is reached. */
export function namedModel(models: ResolvedModels, ref: { provider: string; model: string }): Model<Api> {
  const model = models.runtime.getModel(ref.provider, ref.model);
  if (!model) throw new Error(`no provider offers ${ref.provider}/${ref.model}`);
  return model;
}

/** Whether a built-in provider has an account or a key, so a request to it can be answered. */
export const isConnected = (models: Models, provider: string): boolean => models.builtins().has(provider) && models.runtime.getProviderAuthStatus(provider).configured;

/** Whether a call to this model could be answered: its provider is connected or listed in models.json, and offers it. */
export const offersModel = (models: Models, ref: { provider: string; model: string }): boolean =>
  (Object.hasOwn(models.file().providers, ref.provider) || isConnected(models, ref.provider)) && models.runtime.getModel(ref.provider, ref.model) !== undefined;

/** The most `model` lists per million tokens for a request of at most `inputTokens`. Writing to the cache can cost more than plain input. */
export function listedPrice(model: Model<Api>, inputTokens: number): TierPrice {
  const rates = [model.cost, ...(model.cost.tiers ?? []).filter((t) => inputTokens > t.inputTokensAbove)];
  return { inputPerMTok: Math.max(...rates.flatMap((r) => [r.input, r.cacheRead, r.cacheWrite])), outputPerMTok: Math.max(...rates.map((r) => r.output)) };
}

/** The model a session runs on: the one its record names or else its tier's, with its output ceiling lowered when the record asks for that. */
export function sessionModel(models: ResolvedModels, record: Pick<SessionRecord, "tier" | "model" | "maxOutputTokens">): Model<Api> {
  const model = record.model ? namedModel(models, record.model) : models.forTier(record.tier);
  const cap = record.maxOutputTokens;
  return cap && (!model.maxTokens || cap < model.maxTokens) ? { ...model, maxTokens: cap } : model;
}
