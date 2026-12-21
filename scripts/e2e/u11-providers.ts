// U11: connecting the owner's own accounts. First a supervisor alone, which must start and stop its model host as
// models.json moves a tier onto and off the local model port, with no restart. Then the bridge over HTTP: nothing
// connected, a pasted OpenRouter key whose models appear and whose tier runs against a fake OpenRouter, refusals, and
// disconnecting. Then headless Chromium on Settings → Providers: a pasted key, "Sign in with ChatGPT" through a fake
// OpenAI authorization server and pi's own callback on 127.0.0.1:1455, OpenRouter's sign-in finished by pasting the
// redirect address, the Claude card on a stubbed `claude`, the tier picker's connected providers, and a chat started on
// Claude Code. pi's sign-in and request code run unpatched; KESTREL_PROVIDER_TEST_ROUTES points its fixed URLs here.
// No secret may appear in any response, page or log.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatSession, ModelsView, ProvidersView, ProviderView, StreamEvent, Workspace } from "../../shared/types.js";
import { check, childLogs, finish, http, loadPlaywright, makeWorkspace, openStream, PORTS, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U11_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u11-screens");
const MODEL_PORT = Number(process.env.E2E_MODEL_PORT || 4689);
const MODEL_PRIVATE_PORT = Number(process.env.E2E_MODEL_PRIVATE_PORT || 4690);
const CHATGPT_CALLBACK_PORT = 1455;
const OR_MODEL = "openai/gpt-4o-mini";
const OR_MODEL_2 = "openai/gpt-4.1-mini";
const SECRETS = {
  pasted: "sk-or-u11-PASTED-SECRET-5150",
  orOauth: "sk-or-u11-OAUTH-SECRET-6160",
  access: "chatgpt-u11-ACCESS-SECRET-7170",
  refresh: "chatgpt-u11-REFRESH-SECRET-8180",
  anthropic: "sk-ant-u11-SECRET-9190",
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const scratch = mkdtempSync(join(tmpdir(), "kestrel-u11-"));
const spawned: ChildProcess[] = [];
process.on("exit", () => {
  for (const p of spawned) if (p.exitCode === null && p.pid) try { process.kill(-p.pid, "SIGKILL"); } catch {}
  if (!process.env.E2E_KEEP_HOME) rmSync(scratch, { recursive: true, force: true });
});

function portOpen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    sock.once("connect", () => (sock.destroy(), done(true)));
    sock.once("error", () => done(false));
  });
}
async function waitPort(port: number, open: boolean, timeoutMs = 10_000): Promise<boolean> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(100)) if ((await portOpen(port)) === open) return true;
  return false;
}
async function until<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(150);
    value = await read();
  }
  return value;
}
/** Replaces a file the way Kestrel saves models.json: a temporary file renamed into place. */
function replaceFile(file: string, text: string): void {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

const claudeStub = join(scratch, "claude");
writeFileSync(
  claudeStub,
  [
    "#!/bin/sh",
    'case "$1" in',
    '  --version) echo "9.9.9 (Claude Code stub)" ;;',
    '  auth) [ "$2" = status ] && echo \'{"loggedIn":true,"authMethod":"claude.ai","email":"tester@example.com","orgName":"Tester","subscriptionType":"max","planTier":"default_claude_max_20x"}\' ;;',
    "  *) exit 1 ;;",
    "esac",
    "",
  ].join("\n"),
  { mode: 0o755 },
);
for (const name of ["OPENAI_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY"]) delete process.env[name];

// 1. A supervisor follows models.json: its model host starts when a tier moves onto the local port and stops when it leaves.
{
  const home = join(scratch, "supervisor-home");
  mkdirSync(home);
  const modelsFile = join(home, "models.json");
  const fakeModel = { id: "fake-model", name: "Fake model", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 };
  const fileWith = (economy: "fake" | "local") =>
    JSON.stringify({
      tiers: { economy: { provider: economy, model: "fake-model" }, balanced: { provider: "fake", model: "fake-model" }, frontier: { provider: "fake", model: "fake-model" } },
      providers: {
        fake: { baseUrl: `http://127.0.0.1:${PORTS.fake}/v1`, api: "openai-completions", apiKey: "none", models: [fakeModel] },
        local: { baseUrl: `http://127.0.0.1:${MODEL_PORT}/v1`, api: "openai-completions", apiKey: "none", models: [fakeModel] },
      },
    });
  writeFileSync(modelsFile, fileWith("fake"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ ownerName: "Tester", leadName: null, kestrelOnly: true }));
  const sup = spawn(process.execPath, ["--import", "tsx", join(ROOT, "server/supervisor.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      KESTREL_HOME: home,
      KESTREL_MODELS_FILE: modelsFile,
      KESTREL_PORT: String(PORTS.api),
      KESTREL_BRIDGE_PORT: String(PORTS.bridge),
      KESTREL_LOCAL_MODEL_PORT: String(MODEL_PORT),
      KESTREL_MODEL_PRIVATE_PORT: String(MODEL_PRIVATE_PORT),
      KESTREL_MODEL_COMMAND: JSON.stringify([process.execPath, "--import", "tsx", join(ROOT, "scripts/e2e/fake-llm.ts")]),
      FAKE_LLM_PORT: String(MODEL_PRIVATE_PORT),
      FAKE_LLM_LOG: join(home, "stand-in.jsonl"),
      KESTREL_MODEL_IDLE_MS: "60000",
      KESTREL_GUARDIAN_INTERVAL_MS: "600000",
      KESTREL_CLAUDE_BIN: claudeStub,
    },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  spawned.push(sup);
  const lines: string[] = [];
  sup.stdout?.on("data", (d: Buffer) => lines.push(...d.toString().split("\n")));
  sup.stderr?.on("data", (d: Buffer) => lines.push(...d.toString().split("\n")));
  const saw = (re: RegExp) => until(() => lines.some((l) => re.test(l)), Boolean, 30_000);

  const started = (await saw(/model host is off: no tier in models.json uses/)) && (await waitPort(PORTS.api, true, 30_000));
  check("a supervisor whose tiers avoid the local port starts with its model host off", started && !(await portOpen(MODEL_PORT)), lines.slice(-15));

  replaceFile(modelsFile, fileWith("local"));
  const listening = await waitPort(MODEL_PORT, true, 8_000);
  check("moving a tier onto 127.0.0.1:<model port> makes the running supervisor listen there, with no restart", listening, lines.slice(-10));
  const reply = await fetch(`http://127.0.0.1:${MODEL_PORT}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "fake-model", messages: [{ role: "user", content: "#ack hello" }] }),
  }).then((r) => r.status, () => 0);
  check("a request to the newly hosted port starts the stand-in model and is answered", reply === 200 && lines.some((l) => /model server ready/.test(l)), { reply });

  replaceFile(modelsFile, "{ half saved");
  await sleep(1500);
  check("a half-saved models.json leaves the model host as it is", (await portOpen(MODEL_PORT)) && lines.some((l) => /model host unchanged: models.json is unreadable/.test(l)));

  replaceFile(modelsFile, fileWith("fake"));
  const stopped = await waitPort(MODEL_PORT, false, 8_000);
  check(
    "moving the tier off the local port stops the model host and its model server",
    stopped && (await waitPort(MODEL_PRIVATE_PORT, false, 8_000)) && lines.some((l) => /model host stopped: no tier in models.json uses/.test(l)),
    lines.slice(-10),
  );

  const exited = new Promise((r) => sup.once("exit", r));
  process.kill(-sup.pid!, "SIGTERM");
  await Promise.race([exited, sleep(10_000)]);
  const freed = (await waitPort(PORTS.api, false)) && (await waitPort(PORTS.bridge, false)) && !(await portOpen(MODEL_PORT));
  check("the supervisor stops cleanly and frees every port", sup.exitCode === 0 && freed, { code: sup.exitCode });
}

// A fake OpenAI authorization server, a fake OpenRouter (authorization and chat completions) and their records.
const challenges = new Map<string, { challenge: string; extra?: Record<string, string> }>();
const fake = { authorize: [] as Record<string, string>[], exchanges: [] as string[], completions: [] as { model: string; bearer: string }[], unexpected: [] as string[] };
const ISSUED_CLIENT = "client-u11-issued";
const verifierOk = (code: string, verifier: string) => challenges.get(code)?.challenge === createHash("sha256").update(verifier).digest("base64url");
async function body(req: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
}
function approvePage(res: ServerResponse, provider: string, href: string): void {
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(`<!doctype html><title>Fake ${provider} sign-in</title><h1>Fake ${provider}</h1><a id="approve" href="${href.replace(/&/g, "&amp;")}">Approve</a>`);
}
function bearerName(header: string | undefined): string {
  const token = header?.replace(/^Bearer /, "") ?? "";
  return token === SECRETS.pasted ? "pasted" : token === SECRETS.orOauth ? "oauth" : token ? "other" : "none";
}
const fakeServer = createHttpServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const q = Object.fromEntries(url.searchParams);
  if (req.method === "GET" && url.pathname === "/api/accounts/authorize") {
    fake.authorize.push({ provider: "openai", ...q });
    const code = `oa-${randomUUID()}`;
    challenges.set(code, { challenge: q.code_challenge, extra: { redirect: q.redirect_uri } });
    return approvePage(res, "OpenAI", `${q.redirect_uri}?code=${code}&state=${encodeURIComponent(q.state)}&client_id=${ISSUED_CLIENT}`);
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/oauth/token") {
    const form = Object.fromEntries(new URLSearchParams(await body(req)));
    const ok = form.grant_type === "authorization_code" && form.client_id === ISSUED_CLIENT && verifierOk(form.code, form.code_verifier) && challenges.get(form.code)?.extra?.redirect === form.redirect_uri;
    fake.exchanges.push(`openai:${ok}`);
    res.writeHead(ok ? 200 : 400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(ok ? { access_token: SECRETS.access, refresh_token: SECRETS.refresh, id_token: "h.p.s", scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct", expires_in: 3600 } : { error: "invalid_grant" }));
  }
  if (req.method === "GET" && url.pathname === "/auth") {
    fake.authorize.push({ provider: "openrouter", ...q });
    const code = `or-${randomUUID()}`;
    challenges.set(code, { challenge: q.code_challenge });
    return approvePage(res, "OpenRouter", `${q.callback_url}?code=${code}`);
  }
  if (req.method === "POST" && url.pathname === "/api/v1/auth/keys") {
    const b = JSON.parse(await body(req)) as { code: string; code_verifier: string };
    const ok = verifierOk(b.code, b.code_verifier);
    fake.exchanges.push(`openrouter:${ok}`);
    res.writeHead(ok ? 200 : 400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(ok ? { key: SECRETS.orOauth } : { error: "bad code" }));
  }
  if (req.method === "POST" && url.pathname === "/api/v1/chat/completions") {
    const b = JSON.parse(await body(req)) as { model: string; stream?: boolean };
    const bearer = bearerName(req.headers.authorization);
    fake.completions.push({ model: b.model, bearer });
    if (bearer !== "pasted" && bearer !== "oauth") {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "no valid key" } }));
    }
    const text = `OPENROUTER-SAYS-HI via ${bearer}`;
    const id = "chatcmpl-u11";
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model: b.model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model: b.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model: b.model, choices: [], usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 } })}\n\n`);
    return res.end("data: [DONE]\n\n");
  }
  fake.unexpected.push(`${req.method} ${url.pathname}`);
  res.writeHead(404).end();
});
const fakeOrigin = await new Promise<string>((done) => fakeServer.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(fakeServer.address() as { port: number }).port}`)));
process.env.KESTREL_PROVIDER_TEST_ROUTES = JSON.stringify({ "https://openrouter.ai": fakeOrigin, "https://auth.openai.com": fakeOrigin });
process.env.KESTREL_CLAUDE_BIN = claudeStub;

const playwright = await loadPlaywright();
if (typeof playwright !== "string" && process.env.U11_SKIP_BUILD !== "1") {
  const build = spawnSync(join(ROOT, "node_modules", ".bin", "vite"), ["build", "--logLevel", "error"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error("vite build failed");
}

if (await portOpen(CHATGPT_CALLBACK_PORT)) throw new Error(`port ${CHATGPT_CALLBACK_PORT} is taken; pi's ChatGPT sign-in needs it. Stop whatever holds it (a Codex CLI login?) first.`);
const stack = await startStack();
const url = (path: string) => `${stack.api}${path}`;
const authFile = join(stack.home, "pi", "auth.json");
const seen: string[] = [];
/** Every response body the check reads goes through here, so the secret scan covers them all. */
async function call<T = any>(method: string, path: string, payload?: unknown): Promise<{ status: number; body: T }> {
  const res = await http<T>(method, url(path), payload);
  seen.push(JSON.stringify(res.body));
  return res;
}
const providers = async () => (await call<ProvidersView>("GET", "/api/providers")).body;
const card = (v: ProvidersView, id: string) => v.providers.find((p) => p.id === id) as Extract<ProviderView, { kind: "pi" }>;
const models = async () => (await call<ModelsView>("GET", "/api/models")).body;
const tierOf = (v: ModelsView, tier: string) => v.tiers.find((t) => t.tier === tier)!;
const getChat = async (id: string) => (await call<{ chat: ChatSession & { running: boolean } }>("GET", `/api/chats/${id}`)).body.chat;
const readAuth = (): Record<string, { type: string }> => (existsSync(authFile) ? JSON.parse(readFileSync(authFile, "utf8")) : {});
const authMode = () => (existsSync(authFile) ? (statSync(authFile).mode & 0o777).toString(8) : "missing");
const ws = (await call<{ workspace: Workspace }>("POST", "/api/workspaces", { path: makeWorkspace({ "notes.txt": "hello\n" }) })).body.workspace;

async function reply(chatId: string, prompt: string): Promise<string> {
  const tap = await openStream(url(`/api/chats/${chatId}/stream`));
  await call("POST", `/api/chats/${chatId}/messages`, { prompt });
  await tap.next((e: StreamEvent) => e.type === "run_end", 30_000);
  tap.close();
  const last = (await getChat(chatId)).messages.at(-1);
  return `${last?.text ?? ""}${last?.error ? ` [error: ${last.error}]` : ""}`;
}

// 2. The bridge over HTTP.
{
  const first = await providers();
  check(
    "GET /api/providers lists ChatGPT, OpenRouter, the Claude subscription and the Anthropic key, none connected",
    first.providers.map((p) => p.id).join() === "chatgpt,openrouter,claude-code,anthropic" &&
      first.providers.every((p) => p.kind === "claude-code" || (!p.state.connected && p.login === null)) &&
      card(first, "openrouter").modelCount > 100 &&
      card(first, "chatgpt").signIn && !card(first, "chatgpt").pasteKey && !card(first, "anthropic").signIn && card(first, "anthropic").pasteKey,
    first,
  );
  check("with nothing connected, the tier picker offers only the providers in models.json", (await models()).choices.map((c) => c.name).join() === "fake");

  const refusals = await Promise.all([
    call("POST", "/api/providers/anthropic/login"),
    call("POST", "/api/providers/chatgpt/key", { key: "sk-whatever" }),
    call("POST", "/api/providers/claude-code/key", { key: "sk-whatever" }),
    call("POST", "/api/providers/openrouter/key", { key: "!cat" }),
    call("POST", "/api/providers/openrouter/login/paste", { url: "http://127.0.0.1:1/x?code=1" }),
    call("DELETE", "/api/providers/nobody"),
  ]);
  check(
    "the bridge refuses an Anthropic sign-in, a ChatGPT key, a Claude Code key, a key that runs a command, a paste with no sign-in, and an unknown account",
    refusals.every((r) => r.status === 400) && Object.keys(readAuth()).length === 0,
    refusals.map((r) => [r.status, r.body.error]),
  );

  const saved = await call<ProvidersView>("POST", "/api/providers/openrouter/key", { key: SECRETS.pasted });
  const or = card(saved.body, "openrouter");
  check(
    "a pasted OpenRouter key connects it, stored in pi's auth file with mode 600",
    saved.status === 200 && or.state.connected && or.state.via === "key" && readAuth().openrouter?.type === "api_key" && authMode() === "600",
    { status: saved.status, state: or?.state, mode: authMode() },
  );
  const withOr = await models();
  const orChoice = withOr.choices.find((c) => c.name === "openrouter");
  check("its models appear in the tier picker, OpenRouter's whole catalogue among them", orChoice?.source === "connected" && orChoice.label === "OpenRouter" && orChoice.models.length > 100 && orChoice.models.some((m) => m.id === OR_MODEL), orChoice?.models.length);

  const tier = await call<ModelsView>("PUT", "/api/models/tiers/frontier", { provider: "openrouter", model: OR_MODEL });
  check("a tier saved on OpenRouter reports the connection as its key", tier.status === 200 && tierOf(tier.body, "frontier").key.kind === "connected", tierOf(tier.body, "frontier")?.key);
  const chat = (await call<{ chat: ChatSession }>("POST", `/api/workspaces/${ws.id}/chats`, { modelTier: "frontier" })).body.chat;
  const answer = await reply(chat.id, "Say hi");
  check(
    "a chat on that tier is answered by the fake OpenRouter, which received the pasted key",
    answer.includes("OPENROUTER-SAYS-HI via pasted") && fake.completions.at(-1)?.model === OR_MODEL && fake.completions.at(-1)?.bearer === "pasted",
    { answer, last: fake.completions.at(-1) },
  );

  const anth = card((await call<ProvidersView>("POST", "/api/providers/anthropic/key", { key: SECRETS.anthropic })).body, "anthropic");
  check("an Anthropic Console key connects the anthropic provider", anth.state.connected && anth.state.via === "key" && readAuth().anthropic?.type === "api_key");
  const anthOff = card((await call<ProvidersView>("DELETE", "/api/providers/anthropic")).body, "anthropic");
  check("disconnecting it removes its credential", !anthOff.state.connected && !readAuth().anthropic);

  const off = await call<ProvidersView>("DELETE", "/api/providers/openrouter");
  const afterOff = await models();
  check(
    "disconnecting OpenRouter removes its credential, and the tier on it reports that it is not connected",
    off.status === 200 && !card(off.body, "openrouter").state.connected && !readAuth().openrouter && tierOf(afterOff, "frontier").key.kind === "missing" && !afterOff.choices.some((c) => c.name === "openrouter"),
    { auth: Object.keys(readAuth()), key: tierOf(afterOff, "frontier").key },
  );

  const refused = await call("PATCH", `/api/chats/${chat.id}`, { engine: "claude-code" });
  const empty = (await call<{ chat: ChatSession }>("POST", `/api/workspaces/${ws.id}/chats`, {})).body.chat;
  const switched = await call<{ chat: ChatSession }>("PATCH", `/api/chats/${empty.id}`, { engine: "claude-code" });
  check(
    "an empty chat can switch to Claude Code, and a chat with messages keeps its engine",
    refused.status === 409 && (await getChat(chat.id)).engine === "pi" && switched.status === 200 && switched.body.chat.engine === "claude-code",
    { refused: refused.status, switched: switched.body },
  );
  await call("DELETE", `/api/chats/${empty.id}`);
}

// 3. The browser.
if (typeof playwright === "string") {
  console.log(`SKIP browser part: ${playwright}. Only the supervisor and bridge parts were checked.`);
} else {
  mkdirSync(SHOTS, { recursive: true });
  const browser = await playwright.chromium.launch({ executablePath: playwright.executablePath });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("console", (m: { type(): string; text(): string }) => m.type() === "error" && errors.push(m.text()));
    page.on("pageerror", (e: Error) => errors.push(e.message));
    const pages: string[] = [];
    const visible = async (locator: any, timeout = 20_000) => locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
    const textOf = async (locator: any): Promise<string> => ((await locator.count()) ? await locator.first().innerText() : "");
    const shot = async (name: string) => {
      pages.push(await page.content());
      await page.screenshot({ path: join(SHOTS, name) });
    };
    const cardEl = (id: string) => page.locator(`[data-provider-card="${id}"]`);
    const connection = async (id: string) => cardEl(id).locator("[data-connection]").first().getAttribute("data-connection");

    await page.goto(`${stack.api}/`);
    await page.getByRole("button", { name: "Settings" }).first().click();
    await page.locator('nav[aria-label="Settings sections"]').getByRole("button", { name: "Providers" }).click();
    await visible(cardEl("anthropic"));
    const claude = cardEl("claude-code");
    check(
      "Settings → Providers shows the four accounts, the Claude card reading the stubbed Claude Code status",
      (await page.locator("[data-provider-card]").count()) === 4 &&
        (await visible(claude.getByText("Signed in as tester@example.com"))) &&
        /Plan: Max · max 20x/.test(await textOf(claude)) &&
        /through the official Claude Code app/.test(await textOf(claude)) &&
        (await connection("chatgpt")) === "disconnected" && (await connection("openrouter")) === "disconnected",
      await textOf(claude),
    );
    check("the Anthropic card says Max, Ultra and Team plans include API credits a Console key draws on", /Max, Ultra and Team plans include monthly API credits/.test(await textOf(cardEl("anthropic"))));
    await shot("u11-providers.png");

    // A pasted key.
    await cardEl("openrouter").getByLabel("OpenRouter key").fill(SECRETS.pasted);
    await cardEl("openrouter").getByRole("button", { name: "Save key" }).click();
    await until(() => connection("openrouter"), (c) => c === "connected");
    check(
      "pasting an OpenRouter key on its card connects it, and the key box empties",
      /Connected · key saved/.test(await textOf(cardEl("openrouter"))) && (await cardEl("openrouter").getByLabel("OpenRouter key").inputValue()) === "",
    );

    // Sign in with ChatGPT: pending while the fake OpenAI page waits, then connected through pi's loopback callback.
    const chatgptPopup = context.waitForEvent("page");
    await cardEl("chatgpt").getByRole("button", { name: "Sign in with ChatGPT" }).click();
    const popup = await chatgptPopup;
    await popup.waitForURL(/\/api\/accounts\/authorize/, { timeout: 15_000 });
    check(
      "Sign in with ChatGPT opens OpenAI's sign-in page, and the card waits with a way to paste the address back",
      (await visible(cardEl("chatgpt").locator('[data-login="waiting"]'))) && (await visible(cardEl("chatgpt").getByLabel("Redirect address"))),
    );
    const asked = fake.authorize.find((a) => a.provider === "openai");
    check(
      "the sign-in names Kestrel to OpenAI, with a stable installation id and pi's loopback callback",
      asked?.agent_name_hint === "Kestrel" && /^urn:uuid:[0-9a-f-]{36}$/.test(asked.ext_agent_host_id ?? "") && asked.redirect_uri === `http://127.0.0.1:${CHATGPT_CALLBACK_PORT}/auth/callback` && asked.scope?.includes("chatgpt.tokens.use.direct"),
      asked,
    );
    await shot("u11-chatgpt-waiting.png");
    await popup.click("#approve");
    await popup.waitForURL(new RegExp(`^http://127\\.0\\.0\\.1:${CHATGPT_CALLBACK_PORT}/auth/callback`), { timeout: 15_000 });
    const landed = await popup.locator("body").innerText().catch(() => "");
    await until(() => connection("chatgpt"), (c) => c === "connected");
    check(
      "approving connects ChatGPT: pi's callback page confirms, the card says signed in, and the token sits in pi's auth file with mode 600",
      /ChatGPT authentication completed/.test(landed) && /Connected · signed in/.test(await textOf(cardEl("chatgpt"))) && readAuth().openai?.type === "oauth" && authMode() === "600" && fake.exchanges.includes("openai:true"),
      { landed, auth: readAuth().openai?.type, exchanges: fake.exchanges },
    );
    await popup.close();
    await shot("u11-chatgpt-connected.png");

    // OpenRouter's sign-in finished by pasting the redirect address, as when the browser cannot reach Kestrel.
    const orPopupEvent = context.waitForEvent("page");
    await cardEl("openrouter").getByRole("button", { name: "Sign in again" }).click();
    const orPopup = await orPopupEvent;
    await orPopup.waitForURL(/\/auth\?callback_url=/, { timeout: 15_000 });
    const redirect = await orPopup.locator("#approve").getAttribute("href");
    await orPopup.close();
    const pasteBox = cardEl("openrouter").getByLabel("Redirect address");
    await pasteBox.fill("http://127.0.0.1:9/elsewhere?code=nope");
    const errorsBefore = errors.length;
    await cardEl("openrouter").getByRole("button", { name: "Use this address" }).click();
    check(
      "a pasted address that is not the sign-in's own is refused, and the sign-in keeps waiting",
      (await visible(cardEl("openrouter").getByText("Paste the whole address"))) && (await visible(cardEl("openrouter").locator('[data-login="waiting"]'))),
      await textOf(cardEl("openrouter")),
    );
    // The refusal is a 400, which Chromium logs as a console error; it is the only one this step may add.
    if (errors.length === errorsBefore + 1 && /status of 400/.test(errors.at(-1) ?? "")) errors.pop();
    await pasteBox.fill(redirect ?? "");
    await cardEl("openrouter").getByRole("button", { name: "Use this address" }).click();
    await until(() => textOf(cardEl("openrouter")), (t) => /Connected · signed in/.test(t));
    check(
      "pasting the address the browser ended on finishes OpenRouter's sign-in through pi, with a checked PKCE exchange",
      /Connected · signed in/.test(await textOf(cardEl("openrouter"))) && readAuth().openrouter?.type === "oauth" && fake.exchanges.includes("openrouter:true"),
      { exchanges: fake.exchanges, text: await textOf(cardEl("openrouter")) },
    );
    await shot("u11-openrouter-signed-in.png");

    // The tier picker offers what is connected, and the model list is searchable.
    await page.locator('nav[aria-label="Settings sections"]').getByRole("button", { name: "Models" }).click();
    const frontier = page.locator('[data-tier-card="frontier"]');
    await visible(frontier);
    await frontier.getByLabel("Provider").fill("");
    const providerList = page.getByRole("listbox");
    await visible(providerList);
    const listed = await providerList.innerText();
    check("the provider field lists the connected providers, the file's own, and a custom OpenAI-compatible server", /Connected[\s\S]*openai[\s\S]*openrouter[\s\S]*In models\.json[\s\S]*fake[\s\S]*Custom OpenAI-compatible server/.test(listed), listed);
    await providerList.getByRole("option", { name: /^openrouter/ }).click();
    await frontier.getByLabel("Model ID").fill("gpt-4.1-mi");
    const options = await page.getByRole("listbox").getByRole("option").allInnerTexts();
    await sleep(400);
    check("typing in the model field narrows OpenRouter's catalogue to the matches", options.length > 0 && options.length < 20 && options.some((o: string) => o.includes(OR_MODEL_2)), options);
    await shot("u11-model-search.png");
    await page.getByRole("listbox").getByRole("option", { name: new RegExp(`^${OR_MODEL_2.replace("/", "\\/")}`) }).first().click();
    check("a connected provider needs no base URL or key on the tier card", (await frontier.getByLabel("Base URL").count()) === 0 && /Connected in Settings → Providers|connected in Settings → Providers/.test(await textOf(frontier)));
    await frontier.getByRole("button", { name: "Save changes" }).click();
    await until(models, (v) => tierOf(v, "frontier").provider === "openrouter" && tierOf(v, "frontier").model === OR_MODEL_2);
    const chat = (await call<{ chat: ChatSession }>("POST", `/api/workspaces/${ws.id}/chats`, { modelTier: "frontier" })).body.chat;
    check(
      "the tier saved from the picker runs on OpenRouter's newly picked model with the key its sign-in produced",
      (await reply(chat.id, "Say hi again")).includes("OPENROUTER-SAYS-HI via oauth") && fake.completions.at(-1)?.model === OR_MODEL_2,
      fake.completions.at(-1),
    );
    await call("DELETE", `/api/chats/${chat.id}`);

    // Disconnect, and the tier says so.
    await page.locator('nav[aria-label="Settings sections"]').getByRole("button", { name: "Providers" }).click();
    await cardEl("openrouter").getByRole("button", { name: "Disconnect" }).click();
    await until(() => connection("openrouter"), (c) => c === "disconnected");
    await page.locator('nav[aria-label="Settings sections"]').getByRole("button", { name: "Models" }).click();
    const missing = page.locator('[data-tier-card="frontier"] [data-key-state="missing"]');
    check("after Disconnect the frontier tier card says OpenRouter is not connected", (await visible(missing)) && /not connected/.test(await textOf(missing)) && !readAuth().openrouter);
    await page.locator('[data-tier-card="frontier"]').screenshot({ path: join(SHOTS, "u11-tier-missing.png") });
    pages.push(await page.content());

    // A chat started on Claude Code.
    await page.getByRole("button", { name: "New chat" }).first().click();
    const engineTrigger = page.locator("[data-engine-trigger]");
    await visible(engineTrigger);
    check("an empty chat's composer offers the engine, starting on Kestrel", (await engineTrigger.getAttribute("data-engine-trigger")) === "pi");
    await engineTrigger.click();
    await visible(page.locator('[data-engine="claude-code"]'));
    await sleep(400);
    await shot("u11-engine-picker.png");
    await page.locator('[role="option"][data-engine="claude-code"][data-tier="balanced"]').click();
    await until(() => engineTrigger.getAttribute("data-engine-trigger"), (e) => e === "claude-code");
    const chatsNow = (await call<{ chats: { id: string; engine?: string }[] }>("GET", `/api/workspaces/${ws.id}/chats`)).body.chats;
    const created = page.waitForRequest((r: { method(): string; url(): string }) => r.method() === "POST" && /\/api\/workspaces\/[^/]+\/chats$/.test(r.url()));
    await page.getByRole("button", { name: "New chat" }).first().click();
    const posted = JSON.parse((await created).postData() ?? "{}");
    const fresh = await until(
      async () => (await call<{ chats: { id: string }[] }>("GET", `/api/workspaces/${ws.id}/chats`)).body.chats.find((c) => !chatsNow.some((o) => o.id === c.id)),
      Boolean,
    );
    check(
      "picking Claude Code switches that chat only: the next new chat names no engine and starts on the default, Kestrel (U12)",
      chatsNow.some((c) => c.engine === "claude-code") && !("engine" in posted) && fresh !== undefined && (await getChat(fresh.id)).engine === "pi",
      { posted, fresh },
    );

    check("no console errors", errors.length === 0, errors);

    const leaked = Object.entries(SECRETS).filter(([, secret]) => [...seen, ...pages, childLogs()].some((t) => t.includes(secret)));
    const files = [join(stack.home, "models.test.json"), ...readdirSync(join(stack.home, "chats")).map((f) => join(stack.home, "chats", f))];
    const inFiles = files.filter((f) => Object.values(SECRETS).some((s) => readFileSync(f, "utf8").includes(s)));
    check("no key or token appears in any response, page, log, chat file or models.json", leaked.length === 0 && inFiles.length === 0, { leaked: leaked.map(([k]) => k), inFiles });
    check("the fake servers saw no request they did not expect", fake.unexpected.length === 0, fake.unexpected);
    console.log(`screenshots: ${SHOTS}`);
  } finally {
    await browser.close();
  }
}

fakeServer.close();
fakeServer.closeAllConnections();
await finish();
