import { connect } from "node:net";
import type { Express, Request, Response } from "express";
import { getSupportedThinkingLevels, type ModelCost } from "@earendil-works/pi-ai";
import type { ApiKeyState, ModelsView, ModelTestResult, ModelTier, ProviderChoice, ProviderModel, TierEdit, TierModelInfo } from "../../shared/types.js";
import { DEFAULT_MODEL, type ModelsFile, TIERS } from "./models-file.js";
import { isConnected, type Models } from "./models.js";
import type { PiManagerPool } from "./pool.js";
import { routeUrl } from "./providers.js";

// The Models settings page and the composer's tier picker: what each tier points at,
// edits to one tier, and a test call. A provider's key is reported only as where it comes from, never as its value.

const LISTED: readonly ModelTier[] = ["frontier", "balanced", "economy"];
const PROBE_MS = 1500;
const TEST_MS = 60_000;

class BadRequest extends Error {}

function parseTier(raw: unknown): ModelTier {
  if (TIERS.includes(raw as ModelTier)) return raw as ModelTier;
  throw new BadRequest(`tier must be one of ${TIERS.join(", ")}`);
}

function parseEdit(raw: unknown): TierEdit {
  const b = (raw ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : undefined);
  const provider = text(b.provider) ?? "";
  const model = text(b.model) ?? "";
  if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(provider)) throw new BadRequest("provider must be a name of letters, digits, dots, dashes or underscores");
  if (!model || /\s/.test(model)) throw new BadRequest("model must be a model id without spaces");
  const baseUrl = text(b.baseUrl) || undefined;
  if (baseUrl && !/^https?:$/.test(URL.parse(baseUrl)?.protocol ?? "")) throw new BadRequest("baseUrl must be an http or https URL");
  const apiKey = text(b.apiKey) || undefined;
  if (apiKey?.startsWith("!")) throw new BadRequest("A key that runs a command can only be set by editing models.json");
  return { provider, model, ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}) };
}

/** The file with `tier` pointed at the edit's provider and model; a base URL or key goes on the provider entry. */
export function applyTierEdit(file: ModelsFile, tier: ModelTier, edit: TierEdit, builtins: ReadonlySet<string>): ModelsFile {
  const next: ModelsFile = structuredClone(file);
  next.tiers[tier] = { provider: edit.provider, model: edit.model };
  const entry = next.providers[edit.provider];
  if (entry) {
    if (edit.baseUrl) entry.baseUrl = edit.baseUrl;
    if (edit.apiKey) entry.apiKey = edit.apiKey;
    if (entry.models && !entry.models.some((m) => m.id === edit.model)) entry.models.push({ ...(entry.models[0] ?? DEFAULT_MODEL), id: edit.model, name: edit.model });
  } else if (builtins.has(edit.provider) && !edit.baseUrl) {
    if (edit.apiKey) next.providers[edit.provider] = { apiKey: edit.apiKey };
  } else {
    if (!edit.baseUrl) throw new BadRequest(`${edit.provider} is a new provider, so it needs a base URL`);
    next.providers[edit.provider] = {
      baseUrl: edit.baseUrl,
      api: "openai-completions",
      apiKey: edit.apiKey ?? "none",
      models: [{ ...DEFAULT_MODEL, id: edit.model, name: edit.model }],
    };
  }
  return next;
}

function keyState(models: Models, provider: string): ApiKeyState {
  const raw = models.file().providers[provider]?.apiKey?.trim();
  if (raw === undefined) {
    if (!models.builtins().has(provider)) return { kind: "none" };
    const status = models.runtime.getProviderAuthStatus(provider);
    if (!status.configured) return { kind: "missing" };
    if (status.source === "stored") return { kind: "connected", via: models.runtime.isUsingOAuth(provider) ? "sign-in" : "key" };
    const envNames = status.label && /^[A-Z][A-Z0-9_]*(, [A-Z][A-Z0-9_]*)*$/.test(status.label) ? status.label : undefined;
    return { kind: "pi", source: envNames ?? status.source ?? "pi" };
  }
  if (!raw || raw === "none") return { kind: "none" };
  const env = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(raw);
  if (env) return { kind: "env", name: env[1] };
  if (raw.startsWith("!")) return { kind: "command" };
  return { kind: "saved" };
}

/**
 * Whether something listens at the base URL's host and port: a TCP connect, closed at once, with no request sent. A
 * request would make the supervisor's model host start the local model, and opening
 * the composer must not cost 1.6 GB.
 */
function probe(baseUrl: string): Promise<{ answers: boolean; probeError?: string }> {
  const url = URL.parse(routeUrl(baseUrl));
  if (!url) return Promise.resolve({ answers: false, probeError: "the base URL does not parse" });
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  return new Promise((done) => {
    const sock = connect({ host: url.hostname.replace(/^\[|\]$/g, ""), port, timeout: PROBE_MS });
    const finish = (r: { answers: boolean; probeError?: string }) => {
      sock.destroy();
      done(r);
    };
    sock.once("connect", () => finish({ answers: true }));
    sock.once("timeout", () => finish({ answers: false, probeError: `no answer within ${PROBE_MS / 1000} s` }));
    sock.once("error", (err: NodeJS.ErrnoException) => finish({ answers: false, probeError: err.code === "ECONNREFUSED" ? "nothing is listening there" : (err.code ?? err.message) }));
  });
}

/** The provider field's choices: pi built-ins pi holds credentials for, then the providers models.json defines. */
/** The most a model charges: writing the cache can cost more than plain input, and long prompts can have a dearer rate. */
function topPrice(cost: ModelCost): Pick<ProviderModel, "price"> {
  const rates = [cost, ...(cost.tiers ?? [])];
  const price = { inputPerMTok: Math.max(...rates.flatMap((r) => [r.input, r.cacheWrite])), outputPerMTok: Math.max(...rates.map((r) => r.output)) };
  return price.inputPerMTok > 0 || price.outputPerMTok > 0 ? { price } : {};
}

function providerChoices(models: Models): ProviderChoice[] {
  const runtime = models.runtime;
  const listed = Object.keys(models.file().providers);
  const modelsOf = (name: string) => runtime.getModels(name).map((m) => ({ id: m.id, name: m.name || m.id, ...topPrice(m.cost) }));
  const connected = [...models.builtins()]
    .filter((name) => !listed.includes(name) && isConnected(models, name))
    .sort()
    .map((name): ProviderChoice => ({ name, label: runtime.getProvider(name)?.name ?? name, source: "connected", models: modelsOf(name) }));
  return [...connected, ...listed.map((name): ProviderChoice => ({ name, label: name, source: "models.json", models: modelsOf(name) }))];
}

export async function modelsView(models: Models): Promise<ModelsView> {
  const file = models.file();
  const probes = new Map<string, ReturnType<typeof probe>>();
  const tiers = await Promise.all(
    LISTED.map(async (tier): Promise<TierModelInfo> => {
      const m = models.forTier(tier);
      const { provider, model } = file.tiers[tier];
      const baseUrl = m.baseUrl || null;
      if (baseUrl && !probes.has(baseUrl)) probes.set(baseUrl, probe(baseUrl));
      return {
        tier,
        provider,
        model,
        name: m.name || model,
        baseUrl,
        api: m.api ?? null,
        thinkingLevels: getSupportedThinkingLevels(m),
        contextWindow: m.contextWindow || null,
        maxTokens: m.maxTokens || null,
        images: m.input.includes("image"),
        key: keyState(models, provider),
        ...(baseUrl ? await probes.get(baseUrl)! : { answers: false, probeError: "no base URL" }),
        sharedWith: LISTED.filter((t) => t !== tier && file.tiers[t].provider === provider),
      };
    }),
  );
  return { file: models.path, tiers, choices: providerChoices(models) };
}

async function testTier(models: Models, tier: ModelTier, edit: TierEdit | undefined): Promise<ModelTestResult> {
  const started = Date.now();
  try {
    const resolved = await models.check(edit ? applyTierEdit(models.file(), tier, edit, models.builtins()) : models.file());
    const reply = await resolved.runtime.completeSimple(
      resolved.forTier(tier),
      { messages: [{ role: "user", content: "Reply with the word OK.", timestamp: Date.now() }] },
      { maxTokens: 16, signal: AbortSignal.timeout(TEST_MS) },
    );
    if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(reply.errorMessage || `the model stopped (${reply.stopReason})`);
    return { ok: true, ms: Date.now() - started, reply: reply.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("").trim().slice(0, 200) };
  } catch (err) {
    if (err instanceof BadRequest) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const refused = /ECONNREFUSED (\S+)/.exec(message);
    return { ok: false, error: refused ? `nothing is listening at ${refused[1]}` : message };
  }
}

export function registerModelRoutes(app: Express, models: Models, pool: PiManagerPool): void {
  const route = (handler: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      res.json(await handler(req));
    } catch (err) {
      res.status(err instanceof BadRequest ? 400 : 500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  app.get("/api/models", route(() => modelsView(models)));

  app.put(
    "/api/models/tiers/:tier",
    route(async (req) => {
      const tier = parseTier(req.params.tier);
      const edit = parseEdit(req.body);
      await models.update((file) => applyTierEdit(file, tier, edit, models.builtins())).catch((err: Error) => {
        throw err instanceof BadRequest ? err : new BadRequest(err.message);
      });
      await pool.syncModels();
      return modelsView(models);
    }),
  );

  app.post(
    "/api/models/test",
    route((req) => testTier(models, parseTier(req.body?.tier), req.body?.edit ? parseEdit(req.body.edit) : undefined)),
  );
}
