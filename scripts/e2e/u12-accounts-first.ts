// U12: the owner's own account becomes the default. A supervisor runs the whole stack on a models.json whose three tiers
// are on the stock local model, served by a stand-in on the test model port. Over HTTP: every account's picks are in
// pi's catalog; a pasted OpenRouter key moves all three tiers to OpenRouter's picks in one save, the supervisor's model
// host stops, and a chat runs on the account; a tier the owner pointed elsewhere stays when the next account connects;
// "use for every tier" switches later; config.json's default engine decides a new chat's engine. Then headless Chromium:
// the composer hint, a key pasted on a card and its toast, "Use for every tier", the Models intro, and the default-engine
// control starting new chats on Claude Code. Fake OpenRouter and Anthropic servers answer through pi's own request code
// (KESTREL_PROVIDER_TEST_ROUTES). No secret may appear in any response, page, log, chat file or models.json.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatSession, ModelsView, ProvidersView, ProviderView, StreamEvent, Workspace } from "../../shared/types.js";
import { check as harnessCheck, finish, http, loadPlaywright, openStream, PORTS } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U12_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u12-screens");
const MODEL_PORT = Number(process.env.E2E_MODEL_PORT || 4689);
const MODEL_PRIVATE_PORT = Number(process.env.E2E_MODEL_PRIVATE_PORT || 4690);
const SECRETS = { openrouter: "sk-or-u12-PASTED-SECRET-1212", anthropic: "sk-ant-u12-SECRET-3434" };
const OR_PICKS = { economy: "anthropic/claude-haiku-5.5", balanced: "anthropic/claude-sonnet-5.5", frontier: "anthropic/claude-opus-5.5" };
const ANTH_PICKS = { economy: "claude-haiku-5-5", balanced: "claude-sonnet-5-5", frontier: "claude-opus-5-5" };
const LOCAL = { provider: "kestrel-local", model: "kestrel-local" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => (ok || failed++, harnessCheck(name, ok, detail));

const scratch = mkdtempSync(join(tmpdir(), "kestrel-u12-"));
const home = join(scratch, "home");
const modelsFile = join(home, "models.json");
mkdirSync(home);
let sup: ChildProcess | null = null;
process.on("exit", () => {
  if (sup?.exitCode === null && sup.pid) try { process.kill(-sup.pid, "SIGKILL"); } catch {}
  if (!process.env.E2E_KEEP_HOME) rmSync(scratch, { recursive: true, force: true });
});
for (const name of ["OPENAI_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY"]) delete process.env[name];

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

process.env.KESTREL_HOME = home;
{
  const { CONNECTIONS } = await import("../../server/bridge/providers.js");
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const runtime = await ModelRuntime.create({ authPath: join(scratch, "catalog-auth.json"), modelsPath: join(scratch, "catalog-models.json") });
  const missing = CONNECTIONS.flatMap((c) => (c.kind === "pi" ? Object.entries(c.picks).filter(([, id]) => !runtime.getModel(c.provider, id)).map(([tier, id]) => `${c.id}.${tier}=${id}`) : []));
  const accounts = CONNECTIONS.filter((c) => c.kind === "pi").map((c) => c.id).join();
  check("every account's economy, balanced and frontier pick is a model in pi's catalog", missing.length === 0 && accounts === "chatgpt,openrouter,anthropic", missing);
}

const calls: { route: string; model: string; key: string }[] = [];
const unexpected: string[] = [];
async function body(req: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
}
function keyName(req: IncomingMessage): string {
  const raw = String(req.headers["x-api-key"] ?? req.headers.authorization ?? "").replace(/^Bearer /, "");
  return Object.entries(SECRETS).find(([, s]) => s === raw)?.[0] ?? (raw ? "other" : "none");
}
function messagesReply(res: ServerResponse, model: string, text: string): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...(data as object) })}\n\n`);
  send("message_start", { message: { id: "msg_u12", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } });
  send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 6 } });
  send("message_stop", {});
  res.end();
}
const fakeServer = createServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  const route = path === "/api/v1/messages" ? "openrouter" : path === "/anthropic/v1/messages" ? "anthropic" : null;
  if (req.method === "POST" && route) {
    const { model } = JSON.parse(await body(req)) as { model: string };
    const key = keyName(req);
    calls.push({ route, model, key });
    if (key !== route) return void res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad key" } }));
    return messagesReply(res, model, `ACCOUNT-SAYS-HI via ${route} ${model}`);
  }
  if (path === "/api/v1/models/user") return void res.writeHead(404).end();
  unexpected.push(`${req.method} ${path}`);
  res.writeHead(404).end();
});
const fakeOrigin = await new Promise<string>((done) => fakeServer.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(fakeServer.address() as { port: number }).port}`)));

const claudeStub = join(scratch, "claude");
writeFileSync(
  claudeStub,
  [
    "#!/bin/sh",
    'case "$1" in',
    '  --version) echo "9.9.9 (Claude Code stub)" ;;',
    '  auth) [ "$2" = status ] && echo \'{"loggedIn":true,"authMethod":"claude.ai","email":"tester@example.com","subscriptionType":"max","planTier":"default_claude_max_20x"}\' ;;',
    "  *) exit 1 ;;",
    "esac",
    "",
  ].join("\n"),
  { mode: 0o755 },
);

const stockModel = { id: "kestrel-local", name: "Local model", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 2048 };
writeFileSync(
  modelsFile,
  JSON.stringify({
    tiers: { economy: LOCAL, balanced: LOCAL, frontier: LOCAL },
    providers: { "kestrel-local": { baseUrl: `http://127.0.0.1:${MODEL_PORT}/v1`, api: "openai-completions", apiKey: "none", models: [stockModel] } },
  }),
);
writeFileSync(join(home, "config.json"), JSON.stringify({ ownerName: "Tester", leadName: null, kestrelOnly: true }));

const playwright = await loadPlaywright();
if (typeof playwright !== "string" && process.env.U12_SKIP_BUILD !== "1") {
  const build = spawnSync(join(ROOT, "node_modules", ".bin", "vite"), ["build", "--logLevel", "error"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error("vite build failed");
}

for (const port of [PORTS.api, PORTS.bridge, MODEL_PORT, MODEL_PRIVATE_PORT]) if (await portOpen(port)) throw new Error(`port ${port} is already in use; stop whatever holds it first`);
const lines: string[] = [];
sup = spawn(process.execPath, ["--import", "tsx", join(ROOT, "server/supervisor.ts")], {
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
    KESTREL_PROVIDER_TEST_ROUTES: JSON.stringify({ "https://openrouter.ai": fakeOrigin, "https://api.anthropic.com": `${fakeOrigin}/anthropic` }),
  },
  detached: true,
  stdio: ["ignore", "pipe", "pipe"],
});
sup.stdout?.on("data", (d: Buffer) => lines.push(...d.toString().split("\n")));
sup.stderr?.on("data", (d: Buffer) => lines.push(...d.toString().split("\n")));
const saw = (re: RegExp, timeoutMs = 10_000) => until(() => lines.some((l) => re.test(l)), Boolean, timeoutMs);
const up = (await waitPort(PORTS.api, true, 30_000)) && (await waitPort(PORTS.bridge, true, 30_000));
if (!up) throw new Error(`the stack did not start:\n${lines.slice(-30).join("\n")}`);

const api = `http://127.0.0.1:${PORTS.api}`;
const seen: string[] = [];
async function call<T = any>(method: string, path: string, payload?: unknown): Promise<{ status: number; body: T }> {
  const res = await http<T>(method, `${api}${path}`, payload);
  seen.push(JSON.stringify(res.body));
  return res;
}
type PiCard = Extract<ProviderView, { kind: "pi" }>;
const providers = async () => (await call<ProvidersView>("GET", "/api/providers")).body;
const card = (v: ProvidersView, id: string) => v.providers.find((p) => p.id === id) as PiCard;
const tiersOnDisk = () => (JSON.parse(readFileSync(modelsFile, "utf8")) as { tiers: Record<string, { provider: string; model: string }> }).tiers;
const tiersAre = (provider: string, picks: Record<string, string>) =>
  Object.entries(picks).every(([tier, model]) => tiersOnDisk()[tier]?.provider === provider && tiersOnDisk()[tier]?.model === model);
const getChat = async (id: string) => (await call<{ chat: ChatSession }>("GET", `/api/chats/${id}`)).body.chat;
const standInRequests = () => (existsSync(join(home, "stand-in.jsonl")) ? readFileSync(join(home, "stand-in.jsonl"), "utf8").split("\n").filter(Boolean).length : 0);
const wsDir = join(scratch, "workspace");
mkdirSync(wsDir);
writeFileSync(join(wsDir, "notes.txt"), "hello\n");
const ws = (await call<{ workspace: Workspace }>("POST", "/api/workspaces", { path: wsDir })).body.workspace;

async function reply(chatId: string, prompt: string): Promise<string> {
  const tap = await openStream(`${api}/api/chats/${chatId}/stream`);
  await call("POST", `/api/chats/${chatId}/messages`, { prompt });
  await tap.next((e: StreamEvent) => e.type === "run_end", 30_000);
  tap.close();
  const last = (await getChat(chatId)).messages.at(-1);
  return `${last?.text ?? ""}${last?.error ? ` [error: ${last.error}]` : ""}`;
}
async function newChat(body: Record<string, unknown> = {}): Promise<ChatSession> {
  return (await call<{ chat: ChatSession }>("POST", `/api/workspaces/${ws.id}/chats`, body)).body.chat;
}
async function backToLocal(): Promise<void> {
  for (const tier of ["economy", "balanced", "frontier"]) await call("PUT", `/api/models/tiers/${tier}`, LOCAL);
}

{
  check("with every tier on the stock local model, the supervisor hosts the local model port", (await saw(/model host listening on/)) && (await portOpen(MODEL_PORT)), lines.slice(-10));
  const first = await providers();
  check(
    "nothing is connected at first, every tier counts as still on the local model, and each account names its three picks",
    first.localTiers.join() === "economy,balanced,frontier" &&
      first.providers.every((p) => p.kind === "claude-code" || (!p.state.connected && p.usedBy.length === 0)) &&
      card(first, "openrouter").picks.balanced.id === OR_PICKS.balanced && card(first, "openrouter").picks.balanced.name === "Anthropic: Claude Sonnet 5.5" &&
      card(first, "chatgpt").picks.frontier.name === "GPT-6.2 Astra" && card(first, "anthropic").name === "Anthropic",
    first,
  );

  const saved = await call<ProvidersView>("POST", "/api/providers/openrouter/key", { key: SECRETS.openrouter });
  const or = card(saved.body, "openrouter");
  check(
    "pasting an OpenRouter key moves all three tiers to its picks in one save, answered in the same response",
    saved.status === 200 && or.state.connected && or.usedBy.join() === "economy,balanced,frontier" && saved.body.localTiers.length === 0 && tiersAre("openrouter", OR_PICKS) && (statSync(modelsFile).mode & 0o777) === 0o600,
    { status: saved.status, usedBy: or?.usedBy, tiers: tiersOnDisk() },
  );
  const models = (await call<ModelsView>("GET", "/api/models")).body;
  check("the models view agrees: every tier on OpenRouter, its key the connection", models.tiers.every((t) => t.provider === "openrouter" && t.key.kind === "connected"), models.tiers.map((t) => [t.tier, t.provider, t.model, t.key.kind]));
  check(
    "with no tier left on the local port, the supervisor's model host stops on its own",
    (await waitPort(MODEL_PORT, false, 8_000)) && (await saw(/model host stopped: no tier in models.json uses/)),
    lines.slice(-10),
  );

  const chat = await newChat();
  const answer = await reply(chat.id, "Say hi");
  check(
    "a new chat then runs on the account: OpenRouter's balanced pick answers with the pasted key, and the local stand-in sees nothing",
    answer.includes(`ACCOUNT-SAYS-HI via openrouter ${OR_PICKS.balanced}`) && calls.at(-1)?.key === "openrouter" && standInRequests() === 0,
    { answer, last: calls.at(-1), standIn: standInRequests() },
  );

  const before = statSync(modelsFile).mtimeMs;
  await call("POST", "/api/providers/openrouter/key", { key: SECRETS.openrouter });
  check("connecting again with no tier on the local model leaves models.json untouched", statSync(modelsFile).mtimeMs === before && tiersAre("openrouter", OR_PICKS));

  await call("PUT", "/api/models/tiers/economy", LOCAL);
  await call("PUT", "/api/models/tiers/balanced", LOCAL);
  await waitPort(MODEL_PORT, true, 8_000);
  const anth = await call<ProvidersView>("POST", "/api/providers/anthropic/key", { key: SECRETS.anthropic });
  const disk = tiersOnDisk();
  check(
    "when the next account connects, it takes the tiers still on the local model and leaves the one the owner pointed at OpenRouter",
    card(anth.body, "anthropic").usedBy.join() === "economy,balanced" && card(anth.body, "openrouter").usedBy.join() === "frontier" &&
      disk.economy.model === ANTH_PICKS.economy && disk.balanced.model === ANTH_PICKS.balanced && disk.frontier.provider === "openrouter" && disk.frontier.model === OR_PICKS.frontier,
    { disk, anth: card(anth.body, "anthropic")?.usedBy },
  );
  check("the model host stops again once that save leaves the local port unused", await waitPort(MODEL_PORT, false, 8_000));
  const cheap = await newChat({ modelTier: "economy" });
  const cheapAnswer = await reply(cheap.id, "Say hi cheaply");
  check("an economy chat runs on Anthropic's economy pick with the Console key", cheapAnswer.includes(`ACCOUNT-SAYS-HI via anthropic ${ANTH_PICKS.economy}`) && calls.at(-1)?.key === "anthropic", { cheapAnswer, last: calls.at(-1) });

  const used = await call<ProvidersView>("POST", "/api/providers/openrouter/use");
  check(
    "use for every tier points all three tiers at OpenRouter's picks",
    used.status === 200 && card(used.body, "openrouter").usedBy.length === 3 && card(used.body, "anthropic").usedBy.length === 0 && tiersAre("openrouter", OR_PICKS),
    used.body,
  );
  const refusals = await Promise.all([call("POST", "/api/providers/chatgpt/use"), call("POST", "/api/providers/claude-code/use"), call("POST", "/api/providers/nobody/use")]);
  check(
    "use for every tier refuses an account that is not connected, the Claude Code card and an unknown account",
    refusals.every((r) => r.status === 400) && /Connect ChatGPT first/.test(refusals[0].body.error) && tiersAre("openrouter", OR_PICKS),
    refusals.map((r) => [r.status, r.body.error]),
  );

  const bad = await call("PATCH", "/api/config", { defaultEngine: "gpt" });
  const set = await call<{ config: { defaultEngine: string } }>("PATCH", "/api/config", { defaultEngine: "claude-code" });
  const onDefault = await newChat();
  const named = await newChat({ engine: "pi" });
  check(
    "config.json's defaultEngine decides a new chat's engine, a chat that names one keeps it, and a bad value is refused",
    bad.status === 400 && set.body.config.defaultEngine === "claude-code" && JSON.parse(readFileSync(join(home, "config.json"), "utf8")).defaultEngine === "claude-code" &&
      onDefault.engine === "claude-code" && named.engine === "pi",
    { bad: bad.status, set: set.body, onDefault: onDefault.engine, named: named.engine },
  );
  await call("PATCH", "/api/config", { defaultEngine: "pi" });
  check("set back to Kestrel, new chats start on pi again", (await newChat()).engine === "pi");
  for (const c of [chat, cheap, onDefault, named]) await call("DELETE", `/api/chats/${c.id}`);
}

if (typeof playwright === "string") {
  console.log(`SKIP browser part: ${playwright}. Only the HTTP part was checked.`);
} else {
  await call("DELETE", "/api/providers/openrouter");
  await call("DELETE", "/api/providers/anthropic");
  await backToLocal();
  await waitPort(MODEL_PORT, true, 8_000);
  mkdirSync(SHOTS, { recursive: true });
  const browser = await playwright.chromium.launch({ executablePath: playwright.executablePath });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("console", (m: { type(): string; text(): string }) => m.type() === "error" && errors.push(m.text()));
    page.on("pageerror", (e: Error) => errors.push(e.message));
    const pages: string[] = [];
    const visible = async (locator: any, timeout = 15_000) => locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
    const gone = async (locator: any, timeout = 8_000) => locator.first().waitFor({ state: "hidden", timeout }).then(() => true, () => false);
    const textOf = async (locator: any): Promise<string> => ((await locator.count()) ? await locator.first().innerText() : "");
    const shot = async (name: string) => {
      await sleep(300);
      pages.push(await page.content());
      await page.screenshot({ path: join(SHOTS, name) });
    };
    const hint = page.locator("[data-local-model-hint]");
    const engineTrigger = page.locator("[data-engine-trigger]");
    const cardEl = (id: string) => page.locator(`[data-provider-card="${id}"]`);
    const toastWith = (re: RegExp) => page.locator("[data-sonner-toast]", { hasText: re });
    const openSettings = async (section: string) => {
      await page.getByRole("button", { name: "Settings" }).first().click();
      await page.locator('nav[aria-label="Settings sections"]').getByRole("button", { name: section }).click();
    };
    const newChatButton = () => page.getByRole("button", { name: "New chat" }).first();

    await page.goto(`${api}/`);
    await newChatButton().click();
    await visible(engineTrigger);
    check(
      "an empty Kestrel chat with nothing connected and every tier on the local model shows the hint pointing to Settings → Providers",
      (await visible(hint)) && /free local model/.test(await textOf(hint)) && /Settings → Providers/.test(await textOf(hint)),
      await textOf(hint),
    );
    await shot("u12-composer-hint.png");

    await engineTrigger.click();
    await page.locator('[role="option"][data-engine="claude-code"][data-tier="balanced"]').click();
    await until(() => engineTrigger.getAttribute("data-engine-trigger"), (e) => e === "claude-code");
    check("switching that empty chat to Claude Code hides the hint", await gone(hint));
    const created = page.waitForRequest((r: { method(): string; url(): string }) => r.method() === "POST" && /\/api\/workspaces\/[^/]+\/chats$/.test(r.url()));
    await newChatButton().click();
    const posted = JSON.parse((await created).postData() ?? "{}");
    await until(() => engineTrigger.getAttribute("data-engine-trigger"), (e) => e === "pi");
    check(
      "a chat's own engine pick does not become the default: the next new chat names no engine and starts on Kestrel, with the hint",
      !("engine" in posted) && (await engineTrigger.getAttribute("data-engine-trigger")) === "pi" && (await visible(hint)),
      posted,
    );

    await hint.getByRole("button", { name: "Settings → Providers" }).click();
    check("the hint's link opens Settings → Providers", await visible(cardEl("openrouter")));
    await cardEl("openrouter").getByLabel("OpenRouter key").fill(SECRETS.openrouter);
    await cardEl("openrouter").getByRole("button", { name: "Save key" }).click();
    const tookOver = toastWith(/Kestrel now uses OpenRouter for every tier/);
    const toastShown = await visible(tookOver);
    const toastText = await textOf(tookOver);
    await sleep(500);
    check(
      "pasting a key on the OpenRouter card says in a toast, the only one, that Kestrel now uses OpenRouter for every tier, naming each model",
      toastShown && /Claude Opus 5\.5 \(frontier\), Claude Sonnet 5\.5 \(balanced\), Claude Haiku 5\.5 \(economy\)\. Change it in Settings → Models/.test(toastText) &&
        (await page.locator("[data-sonner-toast]").count()) === 1,
      { toastText, toasts: await page.locator("[data-sonner-toast]").allInnerTexts() },
    );
    check(
      "the card says so too, and offers no Use for every tier while it already serves every tier",
      (await visible(cardEl("openrouter").locator('[data-tier-use="every"]'))) && /Kestrel uses OpenRouter for every tier/.test(await textOf(cardEl("openrouter"))) &&
        (await cardEl("openrouter").getByRole("button", { name: "Use for every tier" }).count()) === 0,
      await textOf(cardEl("openrouter")),
    );
    await shot("u12-openrouter-took-over.png");
    check("the supervisor's model host stops after the key moved every tier off the local model", await waitPort(MODEL_PORT, false, 8_000));

    await newChatButton().click();
    await visible(engineTrigger);
    await page.locator("textarea").first().fill("Say hi from the browser");
    await page.locator("textarea").first().press("Enter");
    const answered = await visible(page.getByText(`ACCOUNT-SAYS-HI via openrouter ${OR_PICKS.balanced}`), 20_000);
    check("with an account connected, a new chat shows no hint and its first message is answered by the account", answered && (await hint.count()) === 0);
    await shot("u12-chat-on-account.png");

    await openSettings("Providers");
    await cardEl("anthropic").getByLabel("Anthropic API key").fill(SECRETS.anthropic);
    await cardEl("anthropic").getByRole("button", { name: "Save key" }).click();
    await visible(cardEl("anthropic").locator('[data-tier-use="none"]'));
    check(
      "a second account connects without moving any tier, says its key is saved, and its card offers Use for every tier",
      /No tier uses Anthropic yet/.test(await textOf(cardEl("anthropic"))) && (await cardEl("anthropic").getByRole("button", { name: "Use for every tier" }).count()) === 1 && tiersAre("openrouter", OR_PICKS) &&
        (await visible(toastWith(/^Anthropic key saved$/))),
      await textOf(cardEl("anthropic")),
    );
    await cardEl("anthropic").getByRole("button", { name: "Use for every tier" }).click();
    const switched = toastWith(/Kestrel now uses Anthropic for every tier/);
    check(
      "Use for every tier moves all three tiers to Anthropic's picks and says so",
      (await visible(switched)) && (await visible(cardEl("anthropic").locator('[data-tier-use="every"]'))) && (await visible(cardEl("openrouter").locator('[data-tier-use="none"]'))) && tiersAre("anthropic", ANTH_PICKS),
      { toast: await textOf(switched), tiers: tiersOnDisk() },
    );
    await shot("u12-use-for-every-tier.png");

    await openSettings("Models");
    const intro = page.locator("[data-models-intro]");
    await visible(page.locator('[data-tier-card="frontier"]'));
    const frontierText = await textOf(page.locator('[data-tier-card="frontier"]'));
    check(
      "Settings → Models says the local model is optional and shows the tiers on Anthropic, without the shared base URL warning a connected provider has no use for",
      /The local model is optional/.test(await textOf(intro)) && /anthropic\/claude-opus-5-5/.test(frontierText) && !/also serves/.test(frontierText),
      { intro: await textOf(intro), frontierText },
    );
    await shot("u12-models-intro.png");

    await openSettings("Providers");
    const claude = cardEl("claude-code");
    const control = claude.getByRole("group", { name: "New chats start on" });
    await visible(control);
    check("the Claude card shows which engine new chats start on, Kestrel by default", (await claude.locator("[data-default-engine]").getAttribute("data-default-engine")) === "pi");
    await control.getByRole("button", { name: "Claude Code" }).click();
    const stored = await until(() => JSON.parse(readFileSync(join(home, "config.json"), "utf8")).defaultEngine, (e) => e === "claude-code");
    check("picking Claude Code there stores defaultEngine in config.json", stored === "claude-code" && /Claude Code, on your Claude plan/.test(await textOf(claude)));
    await claude.scrollIntoViewIfNeeded();
    await shot("u12-default-engine.png");
    const createdOnClaude = page.waitForRequest((r: { method(): string; url(): string }) => r.method() === "POST" && /\/api\/workspaces\/[^/]+\/chats$/.test(r.url()));
    await newChatButton().click();
    const claudeBody = JSON.parse((await createdOnClaude).postData() ?? "{}");
    await until(() => engineTrigger.getAttribute("data-engine-trigger"), (e) => e === "claude-code");
    const chats = (await call<{ chats: { id: string; engine: string; messageCount: number }[] }>("GET", `/api/workspaces/${ws.id}/chats`)).body.chats;
    check(
      "the next new chat starts on Claude Code, from the setting alone, and shows Claude's pickers",
      !("engine" in claudeBody) && chats.some((c) => c.engine === "claude-code" && c.messageCount === 0) && (await visible(page.locator('[data-picker="Autonomy"]'))) && (await hint.count()) === 0,
      { claudeBody, engines: chats.map((c) => c.engine) },
    );
    await openSettings("Providers");
    await claude.getByRole("group", { name: "New chats start on" }).getByRole("button", { name: "Kestrel" }).click();
    await until(() => JSON.parse(readFileSync(join(home, "config.json"), "utf8")).defaultEngine, (e) => e === "pi");

    await call("DELETE", "/api/providers/anthropic");
    await call("DELETE", "/api/providers/openrouter");
    await newChatButton().click();
    await until(() => engineTrigger.getAttribute("data-engine-trigger"), (e) => e === "pi");
    await sleep(800);
    check("with nothing connected but the tiers off the local model, an empty chat shows no hint", (await hint.count()) === 0);

    check("no console errors", errors.length === 0, errors);

    const logs = existsSync(join(home, "logs")) ? readdirSync(join(home, "logs")).map((f) => readFileSync(join(home, "logs", f), "utf8")) : [];
    const files = [modelsFile, join(home, "config.json"), ...readdirSync(join(home, "chats")).map((f) => join(home, "chats", f))];
    const texts = [...seen, ...pages, lines.join("\n"), ...logs, ...files.map((f) => readFileSync(f, "utf8"))];
    const leaked = Object.entries(SECRETS).filter(([, secret]) => texts.some((t) => t.includes(secret)));
    check("no key appears in any response, page, log, chat file, config.json or models.json", leaked.length === 0 && logs.length > 0, { leaked: leaked.map(([k]) => k), logs: logs.length });
    console.log(`screenshots: ${SHOTS}`);
  } finally {
    await browser.close();
  }
}

check("the fake servers saw no request they did not expect", unexpected.length === 0, unexpected);
fakeServer.close();
fakeServer.closeAllConnections();
const exited = new Promise((r) => sup!.once("exit", r));
process.kill(-sup.pid!, "SIGTERM");
await Promise.race([exited, sleep(10_000)]);
const freed = !(await portOpen(PORTS.api)) && !(await portOpen(PORTS.bridge)) && !(await portOpen(MODEL_PORT)) && !(await portOpen(MODEL_PRIVATE_PORT));
check("the supervisor stops cleanly and frees every port", sup.exitCode === 0 && freed, { code: sup.exitCode });
if (failed) console.log(`--- supervisor (last lines)\n${lines.slice(-40).join("\n")}`);
await finish();
