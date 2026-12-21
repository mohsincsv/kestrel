import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthInteraction, AuthPrompt } from "@earendil-works/pi-ai";
import type { Express, Request, Response } from "express";
import type { ConnectionId, ConnectionState, LoginView, ModelTier, ProvidersView, ProviderView } from "../../shared/types.js";
import { KESTREL_HOME } from "../engine/crew.js";
import { localTiers, type ModelsFile, TIERS } from "./models-file.js";
import type { Models } from "./models.js";
import type { PiManagerPool } from "./pool.js";

// Settings → Providers: the owner's own accounts, connected through pi's login flows and
// stored in pi's auth file. Kestrel never sends a credential back; the UI sees only whether one exists and where it lives.

type PiCard = Extract<ProviderView, { kind: "pi" }>;
/** An account row. `picks` are model ids in pi's catalog for the provider: what the account puts on each tier. */
type PiConnection = Omit<PiCard, "state" | "login" | "modelCount" | "picks" | "usedBy"> & { picks: Record<ModelTier, string> };
type Connection = PiConnection | Extract<ProviderView, { kind: "claude-code" }>;

// Which OpenAI models a ChatGPT sign-in token reaches is unverified: these three are also in pi's catalog
// for the ChatGPT plan's Codex backend. OpenRouter's picks are Claude models, which ChatGPT does not offer.
export const CONNECTIONS: readonly Connection[] = [
  {
    kind: "pi",
    id: "chatgpt",
    label: "ChatGPT Plus/Pro",
    name: "ChatGPT",
    provider: "openai",
    signIn: true,
    pasteKey: false,
    picks: { economy: "gpt-6-luna", balanced: "gpt-6.2-sol", frontier: "gpt-6.2-astra" },
  },
  {
    kind: "pi",
    id: "openrouter",
    label: "OpenRouter",
    name: "OpenRouter",
    provider: "openrouter",
    signIn: true,
    pasteKey: true,
    picks: { economy: "anthropic/claude-haiku-5.5", balanced: "anthropic/claude-sonnet-5.5", frontier: "anthropic/claude-opus-5.5" },
  },
  { kind: "claude-code", id: "claude-code", label: "Claude subscription" },
  // pi also offers a Claude subscription sign-in for `anthropic`. Anthropic's terms bar apps from holding Claude.ai
  // credentials, so this account takes a Console API key only, and the subscription runs through Claude Code.
  {
    kind: "pi",
    id: "anthropic",
    label: "Anthropic API key",
    name: "Anthropic",
    provider: "anthropic",
    signIn: false,
    pasteKey: true,
    picks: { economy: "claude-haiku-5-5", balanced: "claude-sonnet-5-5", frontier: "claude-opus-5-5" },
  },
];

const URL_WAIT_MS = 15_000;
// pi's ChatGPT flow waits for the browser forever and holds port 1455 meanwhile, so Kestrel gives every sign-in a limit.
const LOGIN_LIMIT_MS = 10 * 60_000;

class BadRequest extends Error {}

/**
 * Test-only: `KESTREL_PROVIDER_TEST_ROUTES` maps real URL prefixes to loopback ones, so the end-to-end check runs pi's own
 * sign-in and request code against fake servers. pi hard-codes its OAuth endpoints, so the bridge rewrites `fetch` and the
 * sign-in address it hands the UI. Read once at startup; any target off loopback stops the bridge.
 */
const TEST_ROUTES: ReadonlyArray<readonly [string, string]> = Object.entries(
  JSON.parse(process.env.KESTREL_PROVIDER_TEST_ROUTES || "{}") as Record<string, string>,
).map(([from, to]) => {
  if (!/^http:\/\/127\.0\.0\.1:\d+(\/|$)/.test(to)) throw new Error(`KESTREL_PROVIDER_TEST_ROUTES may only point at http://127.0.0.1, not ${to}`);
  return [from, to] as const;
});

/** `url` with a test route applied; unchanged outside the end-to-end check. */
export function routeUrl(url: string): string {
  for (const [from, to] of TEST_ROUTES) if (url.startsWith(from)) return to + url.slice(from.length);
  return url;
}

function installTestRoutes(): void {
  if (!TEST_ROUTES.length) return;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const routed = routeUrl(url);
    if (routed === url) return realFetch(input, init);
    return realFetch(input instanceof Request ? new Request(routed, input) : routed, init);
  };
  console.log(`[bridge] provider test routes on: ${TEST_ROUTES.map(([from, to]) => `${from} -> ${to}`).join(", ")}`);
}

/** The stable id OpenAI's "Sign in with ChatGPT" asks each installation for, made on first use. */
function deviceId(): string {
  const file = join(KESTREL_HOME, "pi", "device-id");
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const id = randomUUID();
  mkdirSync(join(KESTREL_HOME, "pi"), { recursive: true });
  writeFileSync(file, `${id}\n`, { mode: 0o600 });
  return id;
}

type LoginPhase = { name: "starting" } | { name: "waiting"; url: string } | { name: "finishing" } | { name: "failed"; error: string };

/** A sign-in in flight. pi drives it; Kestrel relays the address to open and, while pi waits for one, a pasted redirect. */
interface Login {
  phase: LoginPhase;
  abort: AbortController;
  paste: { hint: string | null; submit(url: string): void } | null;
  settled: Promise<void>;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** `file` with `tiers` on the account's picks, or `file` itself when there is no tier to move. */
function withPicks(file: ModelsFile, c: PiConnection, tiers: readonly ModelTier[]): ModelsFile {
  if (!tiers.length) return file;
  const next = structuredClone(file);
  for (const tier of tiers) next.tiers[tier] = { provider: c.provider, model: c.picks[tier] };
  return next;
}

export function registerProviderRoutes(app: Express, models: Models, pool: PiManagerPool): void {
  installTestRoutes();
  const runtime = models.runtime;
  const logins = new Map<ConnectionId, Login>();

  function stateOf(provider: string): ConnectionState {
    const status = runtime.getProviderAuthStatus(provider);
    if (!status.configured) return { connected: false };
    if (status.source === "stored" || status.source === "runtime") return { connected: true, via: runtime.isUsingOAuth(provider) ? "sign-in" : "key" };
    if (status.source === "environment") return { connected: true, via: "environment", detail: status.label ?? "an environment variable" };
    return { connected: true, via: "models.json", detail: models.path };
  }

  function loginView(login: Login | undefined): LoginView | null {
    if (!login) return null;
    const { phase } = login;
    if (phase.name === "waiting") return { status: "waiting", url: phase.url, pasteHint: login.paste?.hint ?? null };
    return phase.name === "failed" ? { status: "failed", error: phase.error } : { status: phase.name };
  }

  function view(): ProvidersView {
    const file = models.file();
    return {
      providers: CONNECTIONS.map((c): ProviderView =>
        c.kind === "pi"
          ? {
              ...c,
              state: stateOf(c.provider),
              login: loginView(logins.get(c.id)),
              modelCount: runtime.getModels(c.provider).length,
              picks: Object.fromEntries(TIERS.map((t) => [t, { id: c.picks[t], name: runtime.getModel(c.provider, c.picks[t])?.name || c.picks[t] }])) as PiCard["picks"],
              usedBy: TIERS.filter((t) => file.tiers[t].provider === c.provider),
            }
          : c,
      ),
      localTiers: localTiers(file),
    };
  }

  /**
   * A newly connected account takes over every tier still on the stock local model; tiers the owner pointed elsewhere
   * stay. Reads the file as it is on disk, so running it again moves nothing. A failure leaves the connection in place.
   */
  async function adopt(c: PiConnection): Promise<void> {
    await models.update((file) => withPicks(file, c, localTiers(file))).catch((err: unknown) => {
      console.error(`[bridge] ${c.name} connected, but the tiers stayed on the local model: ${errorText(err)}`);
    });
  }

  async function useForEveryTier(c: PiConnection): Promise<void> {
    if (!stateOf(c.provider).connected) throw new BadRequest(`Connect ${c.name} first`);
    await models.update((file) => withPicks(file, c, TIERS));
    await pool.syncModels();
  }

  function connection(raw: unknown, wants: "signIn" | "pasteKey" | "pi"): PiConnection {
    const c = CONNECTIONS.find((x) => x.id === raw);
    if (!c) throw new BadRequest(`unknown account ${String(raw)}; one of ${CONNECTIONS.map((x) => x.id).join(", ")}`);
    if (c.kind !== "pi") throw new BadRequest("Claude Code signs in through its own claude command (POST /api/auth/login)");
    if (wants === "signIn" && !c.signIn) throw new BadRequest(`${c.label} connects with a pasted key, not a sign-in`);
    if (wants === "pasteKey" && !c.pasteKey) throw new BadRequest(`${c.label} connects by signing in, not with a pasted key`);
    return c;
  }

  // Changes to logins and credentials run one at a time. A sign-in holds the queue only until its address is known.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  /** Cancels a sign-in in flight and waits for pi to let go of it, so the ChatGPT callback port is free again. */
  async function cancel(id: ConnectionId): Promise<void> {
    const login = logins.get(id);
    if (!login) return;
    logins.delete(id);
    login.abort.abort();
    await login.settled;
  }

  async function startLogin(c: PiConnection): Promise<void> {
    await cancel(c.id);
    let urlKnown!: () => void;
    const known = new Promise<void>((resolve) => (urlKnown = resolve));
    const login: Login = { phase: { name: "starting" }, abort: new AbortController(), paste: null, settled: Promise.resolve() };
    const interaction: AuthInteraction = {
      signal: login.abort.signal,
      notify(event) {
        if (event.type !== "auth_url") return;
        login.phase = { name: "waiting", url: routeUrl(event.url) };
        urlKnown();
      },
      prompt(p: AuthPrompt) {
        if (p.type !== "manual_code") return Promise.reject(new Error(`Kestrel cannot answer pi's ${p.type} prompt during a sign-in`));
        return new Promise<string>((resolve, reject) => {
          const hint = p.placeholder ?? null;
          login.paste = {
            hint,
            submit(url) {
              if (hint && URL.canParse(hint)) {
                const want = new URL(hint);
                const got = URL.parse(url.trim());
                if (!got || got.origin !== want.origin || got.pathname !== want.pathname) {
                  throw new BadRequest(`Paste the whole address from the browser's address bar. It starts with ${hint}`);
                }
              }
              login.paste = null;
              login.phase = { name: "finishing" };
              resolve(url.trim());
            },
          };
          p.signal?.addEventListener(
            "abort",
            () => {
              login.paste = null;
              reject(new Error("the sign-in no longer takes a pasted address"));
            },
            { once: true },
          );
        });
      },
    };
    logins.set(c.id, login);
    login.settled = runtime.login(c.provider, "oauth", interaction, { getDeviceId: deviceId, agentName: "Kestrel" }).then(
      async () => {
        if (logins.get(c.id) === login) logins.delete(c.id);
        await adopt(c);
        await pool.syncModels();
      },
      (err: unknown) => {
        if (logins.get(c.id) === login && login.phase.name !== "failed") login.phase = { name: "failed", error: errorText(err) };
      },
    );
    setTimeout(() => {
      if (logins.get(c.id) !== login || login.phase.name === "failed") return;
      login.phase = { name: "failed", error: `No sign-in came back within ${LOGIN_LIMIT_MS / 60_000} minutes. Press Sign in to try again.` };
      login.abort.abort();
    }, LOGIN_LIMIT_MS).unref();
    await Promise.race([known, login.settled, new Promise((r) => setTimeout(r, URL_WAIT_MS))]);
  }

  async function saveKey(c: PiConnection, key: string): Promise<void> {
    await cancel(c.id);
    await runtime.login(c.provider, "api_key", {
      prompt: async (p) => {
        if (p.type !== "secret") throw new Error(`Kestrel cannot answer pi's ${p.type} prompt for a key`);
        return key;
      },
      notify: () => {},
    });
    await adopt(c);
    await pool.syncModels();
  }

  async function disconnect(c: PiConnection): Promise<void> {
    await cancel(c.id);
    await runtime.logout(c.provider);
    await pool.syncModels();
  }

  function parseKey(raw: unknown): string {
    const key = typeof raw === "string" ? raw.trim() : "";
    if (!key || /\s/.test(key) || key.length > 500) throw new BadRequest("key must be one API key, without spaces");
    if (/^[!$]/.test(key)) throw new BadRequest("A key may not start with ! or $, which pi reads as a command or a variable. Paste the key itself");
    return key;
  }

  const route = (handler: (req: Request) => Promise<unknown> | unknown) => async (req: Request, res: Response) => {
    try {
      await handler(req);
      res.json(view());
    } catch (err) {
      res.status(err instanceof BadRequest ? 400 : 500).json({ error: errorText(err) });
    }
  };

  app.get("/api/providers", route(() => {}));
  app.post("/api/providers/:id/login", route((req) => serial(() => startLogin(connection(req.params.id, "signIn")))));
  app.post(
    "/api/providers/:id/login/paste",
    route((req) => {
      const login = logins.get(connection(req.params.id, "signIn").id);
      if (!login?.paste) throw new BadRequest("No sign-in is waiting for a pasted address. Press Sign in first.");
      login.paste.submit(String(req.body?.url ?? ""));
    }),
  );
  app.delete("/api/providers/:id/login", route((req) => serial(() => cancel(connection(req.params.id, "pi").id))));
  app.post("/api/providers/:id/key", route((req) => serial(() => saveKey(connection(req.params.id, "pasteKey"), parseKey(req.body?.key)))));
  app.delete("/api/providers/:id", route((req) => serial(() => disconnect(connection(req.params.id, "pi")))));
  app.post("/api/providers/:id/use", route((req) => serial(() => useForEveryTier(connection(req.params.id, "pi")))));
}
