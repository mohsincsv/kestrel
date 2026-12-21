// U10: models you can see and change, and update rows in words. The bridge half runs over HTTP (GET /api/models, a tier
// edit the next run of an open chat uses, the per-chat tier, Test against a working and a dead server, a key that is
// saved but never sent back) and the update-line reader runs as plain functions, so both are covered without a browser.
// Then headless Chromium against kestrel-api serving the production build: the composer's tier picker, Settings →
// Models, and agent and task update rows that open their run.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatSession, ChatSummary, ModelsView, ModelTestResult, StreamEvent, TaskRun, Workspace } from "../../shared/types.js";
import { parseUpdateLine } from "../../shared/update-line.js";
import { updateLine } from "../../server/bridge/extensions/util.js";
import { describeUpdate } from "../../src/lib/update-rows.js";
import { check, finish, http, loadPlaywright, makeWorkspace, openStream, PORTS, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U10_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u10-screens");
const SECRET = "sk-u10-SECRET-4711";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The update-line reader, against the bridge's own formatter.
{
  const fields = { agent: "scout", status: "completed", run: "run-1a2b3c4d", output_ref: "out_abc", error: 'said "no" twice', output: "SCOUT-FOUND-7 The card is in docs\\cards" };
  const line = updateLine("agent-update", fields);
  check("an agent-update line reads back to the fields it was written from", JSON.stringify(parseUpdateLine(line)) === JSON.stringify({ type: "agent-update", fields }), parseUpdateLine(line));
  const cut = parseUpdateLine(line.slice(0, line.indexOf("docs") + 2));
  check("a line cut inside its last quoted value still reads, up to the cut", cut?.fields.output === "SCOUT-FOUND-7 The card is in do" && cut.fields.error === 'said "no" twice', cut);
  check("a line that is not an update line reads as nothing", parseUpdateLine("Lead saw: the update") === null);

  const name = (id: string) => ({ scout: "Scout", engineer: "Engineer" })[id] ?? id;
  const done = describeUpdate(parseUpdateLine(line)!, undefined, name);
  check("a finished agent update reads as the agent finishing, with its output", done?.headline === "Scout finished" && done.detail.startsWith("SCOUT-FOUND-7") && done.agentId === "scout", done);
  const failedLine = parseUpdateLine(updateLine("agent-update", { agent: "scout", status: "failed", run: "run-9", error: "the model refused" }))!;
  check("a failed agent update reads as failed, with its error", describeUpdate(failedLine, undefined, name)?.detail === "the model refused");
  const task: TaskRun = {
    kind: "task", id: "task-0a0b0c0d", sessionId: "task-0a0b0c0d", parentId: "chat-1", chatId: "chat-1", workspaceId: "w", agentId: "engineer",
    brief: "Sort the notes", modelTier: "economy", status: "failed", error: "notes.txt is missing", taskId: "sort-notes", createdAt: "2026-11-22T00:00:00Z",
  };
  const failedTask = describeUpdate(parseUpdateLine(updateLine("task-update", { task: "sort-notes", agent: "engineer", status: "failed" }))!, task, name);
  check(
    "a failed task reads as Task sort-notes failed, with the error from its run, and opens the task's session",
    failedTask?.headline === "Task sort-notes failed" && failedTask.detail === "notes.txt is missing" && failedTask.sessionId === "task-0a0b0c0d",
    failedTask,
  );
  check("a line of another kind gets no words of its own", describeUpdate(parseUpdateLine("trigger-update name=nightly status=fired")!, undefined, name) === null);
}

const playwright = await loadPlaywright();
if (typeof playwright !== "string" && process.env.U10_SKIP_BUILD !== "1") {
  const build = spawnSync(join(ROOT, "node_modules", ".bin", "vite"), ["build", "--logLevel", "error"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error("vite build failed");
}

const stack = await startStack();
const url = (path: string) => `${stack.api}${path}`;
const modelsFile = join(stack.home, "models.test.json");
const readFile = () => JSON.parse(readFileSync(modelsFile, "utf8"));
const fakeUrl = `http://127.0.0.1:${PORTS.fake}/v1`;
const deadPort = await new Promise<number>((done) => {
  const srv = createServer().listen(0, "127.0.0.1", () => {
    const { port } = srv.address() as { port: number };
    srv.close(() => done(port));
  });
});

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(150);
    value = await read();
  }
  return value;
}

const ws = (await http<{ workspace: Workspace }>("POST", url("/api/workspaces"), { path: makeWorkspace({ "notes.txt": "beta\nalpha\n" }) })).body.workspace;
const getChat = async (id: string) => (await http<{ chat: ChatSession & { running: boolean } }>("GET", url(`/api/chats/${id}`))).body.chat;
const getModels = async () => (await http<ModelsView>("GET", url("/api/models"))).body;
const lastModel = () => stack.fakeRequests().at(-1)?.model;
const tierOf = (v: ModelsView, tier: string) => v.tiers.find((t) => t.tier === tier)!;

/** Sends one message and waits for its run to end. */
async function turn(chatId: string, prompt: string): Promise<void> {
  const tap = await openStream(url(`/api/chats/${chatId}/stream`));
  await http("POST", url(`/api/chats/${chatId}/messages`), { prompt });
  await tap.next((e: StreamEvent) => e.type === "run_end", 30_000);
  tap.close();
}

// The bridge half over HTTP.
{
  const view = await getModels();
  check(
    "GET /api/models lists frontier, balanced and economy with provider, model, base URL and that the server answers",
    view.tiers.map((t) => t.tier).join() === "frontier,balanced,economy" &&
      view.tiers.every((t) => t.provider === "fake" && t.model === "fake-model" && t.name === "Fake model" && t.baseUrl === fakeUrl && t.answers && t.key.kind === "none" && t.sharedWith.length === 2) &&
      view.file === modelsFile,
    view,
  );
  check("a model that cannot think offers no thinking level but off", view.tiers.every((t) => t.thinkingLevels.join() === "off"), view.tiers.map((t) => t.thinkingLevels));

  const chat = (await http<{ chat: ChatSession }>("POST", url(`/api/workspaces/${ws.id}/chats`), {})).body.chat;
  await turn(chat.id, "#ack one");
  check("a new pi chat runs on its tier's model", chat.engine === "pi" && chat.modelTier === "balanced" && lastModel() === "fake-model", { tier: chat.modelTier, model: lastModel() });

  const saved = await http<ModelsView>("PUT", url("/api/models/tiers/balanced"), { provider: "fake", model: "fake-balanced" });
  const onDisk = readFile();
  check(
    "saving a tier writes models.json and answers with the new view",
    saved.status === 200 && tierOf(saved.body, "balanced").model === "fake-balanced" && onDisk.tiers.balanced.model === "fake-balanced" && onDisk.providers.fake.models.some((m: { id: string }) => m.id === "fake-balanced"),
    { status: saved.status, tiers: onDisk.tiers },
  );
  await turn(chat.id, "#ack two");
  check("the open chat's next run uses the saved model, without a restart", lastModel() === "fake-balanced", lastModel());

  const handEdited = readFile();
  handEdited.providers.handmade = { ...handEdited.providers.fake, models: [{ ...handEdited.providers.fake.models[0], id: "hand-1" }] };
  writeFileSync(modelsFile, JSON.stringify(handEdited));
  const both = await Promise.all([
    http("PUT", url("/api/models/tiers/economy"), { provider: "fake", model: "fake-economy" }),
    http("PUT", url("/api/models/tiers/frontier"), { provider: "fake", model: "fake-frontier" }),
  ]);
  const merged = readFile();
  check(
    "two saves at once both land, and a hand edit made while the bridge runs survives them",
    both.every((r) => r.status === 200) && merged.tiers.economy.model === "fake-economy" && merged.tiers.frontier.model === "fake-frontier" && merged.providers.handmade?.models[0].id === "hand-1",
    merged.tiers,
  );
  await http("PATCH", url(`/api/chats/${chat.id}`), { modelTier: "economy" });
  await turn(chat.id, "#ack three");
  check("switching the chat's tier switches the model its next run asks for", lastModel() === "fake-economy", lastModel());

  const ok = (await http<ModelTestResult>("POST", url("/api/models/test"), { tier: "economy" })).body;
  check("Test on a working tier gets a reply", ok.ok && ok.reply === "ok", ok);
  const before = JSON.stringify(readFile());
  const dead = (await http<ModelTestResult>("POST", url("/api/models/test"), { tier: "frontier", edit: { provider: "nowhere", model: "m1", baseUrl: `http://127.0.0.1:${deadPort}/v1` } })).body;
  check("Test on a dead endpoint says it did not answer, and saves nothing", !dead.ok && dead.error.length > 0 && JSON.stringify(readFile()) === before, dead);

  const refused = [
    await http("PUT", url("/api/models/tiers/frontier"), { provider: "brand-new", model: "x" }),
    await http("PUT", url("/api/models/tiers/frontier"), { provider: "fake", model: "x", apiKey: "!cat ~/.ssh/id_rsa" }),
    await http("PUT", url("/api/models/tiers/frontier"), { provider: "fake", model: "x", baseUrl: "ftp://example.com" }),
    await http("PUT", url("/api/models/tiers/nonsense"), { provider: "fake", model: "x" }),
  ];
  check(
    "a new provider without a base URL, a command as a key, a non-http URL and an unknown tier are refused with a reason, and nothing is written",
    refused.every((r) => r.status === 400 && typeof r.body.error === "string") && /base URL/.test(refused[0].body.error) && JSON.stringify(readFile()) === before,
    refused.map((r) => [r.status, r.body.error]),
  );

  let hits = 0;
  const counter = createHttpServer((_req, res) => {
    hits++;
    res.end();
  });
  const counterPort = await new Promise<number>((done) => counter.listen(0, "127.0.0.1", () => done((counter.address() as { port: number }).port)));
  await http("PUT", url("/api/models/tiers/frontier"), { provider: "counted", model: "c1", baseUrl: `http://127.0.0.1:${counterPort}/v1` });
  const probed = tierOf(await getModels(), "frontier");
  counter.close();
  check("whether a tier answers is checked without sending its server a request, which would start an on-demand model", probed.answers && hits === 0, { answers: probed.answers, hits });

  const keyed = await http<ModelsView>("PUT", url("/api/models/tiers/frontier"), { provider: "keyed", model: "keyed-1", baseUrl: fakeUrl, apiKey: SECRET });
  const listed = await getModels();
  check(
    "a saved key is stored in models.json (mode 600) and reported only as saved, never sent back",
    keyed.status === 200 &&
      tierOf(keyed.body, "frontier").key.kind === "saved" &&
      !JSON.stringify(keyed.body).includes(SECRET) &&
      !JSON.stringify(listed).includes(SECRET) &&
      readFile().providers.keyed.apiKey === SECRET &&
      (statSync(modelsFile).mode & 0o777) === 0o600,
    { status: keyed.status, key: tierOf(keyed.body, "frontier").key },
  );
  await http("PATCH", url(`/api/chats/${chat.id}`), { modelTier: "frontier" });
  await turn(chat.id, "#ack four");
  check("a tier moved to a new provider is used by the next run", lastModel() === "keyed-1", lastModel());

  // A thinking model, written into the file by hand the way an owner would, then picked up at the next start.
  const file = readFile();
  file.providers.keyed.models[0].reasoning = true;
  writeFileSync(modelsFile, JSON.stringify(file));
  await stack.restartBridge();
  const after = await getModels();
  check(
    "after a restart the saved tiers are still there, and a thinking model lists its levels",
    tierOf(after, "balanced").model === "fake-balanced" && tierOf(after, "frontier").model === "keyed-1" && tierOf(after, "frontier").thinkingLevels.includes("high") && !tierOf(after, "frontier").thinkingLevels.includes("max"),
    after.tiers.map((t) => [t.tier, t.model, t.thinkingLevels]),
  );
}

if (typeof playwright === "string") {
  console.log(`SKIP browser part: ${playwright}. Only the bridge half was checked.`);
} else {
  mkdirSync(SHOTS, { recursive: true });
  const browser = await playwright.chromium.launch({ executablePath: playwright.executablePath });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    const errors: string[] = [];
    page.on("console", (m: { type(): string; text(): string }) => m.type() === "error" && errors.push(m.text()));
    page.on("pageerror", (e: Error) => errors.push(e.message));
    const visible = async (locator: any, timeout = 20_000) => locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
    const textOf = async (locator: any): Promise<string> => ((await locator.count()) ? await locator.first().innerText() : "");
    const shot = (name: string) => page.screenshot({ path: join(SHOTS, name) });
    const openChatTab = async (id: string) => page.locator(`[data-work-area] [title="${(await getChat(id)).title}"]`).first().click();

    async function idle(chatId: string): Promise<void> {
      let quiet = 0;
      await until(async () => ((await getChat(chatId)).running ? (quiet = 0) : ++quiet), (n) => n >= 7, 30_000);
    }
    async function say(chatId: string, prompt: string): Promise<void> {
      await idle(chatId);
      const before = (await getChat(chatId)).messages.length;
      const box = page.locator("textarea").first();
      await box.fill(prompt);
      await box.press("Enter");
      await until(async () => (await getChat(chatId)).messages.length, (n) => n > before);
      await idle(chatId);
    }

    await page.goto(`${stack.api}/`);
    const known = new Set((await http<{ chats: ChatSummary[] }>("GET", url(`/api/workspaces/${ws.id}/chats`))).body.chats.map((c) => c.id));
    await page.getByRole("button", { name: "New chat" }).first().click();
    const chats = await until(async () => (await http<{ chats: ChatSummary[] }>("GET", url(`/api/workspaces/${ws.id}/chats`))).body.chats, (cs) => cs.some((c) => !known.has(c.id)));
    const chatId = chats.find((c) => !known.has(c.id))!.id;
    await page.locator("textarea").first().waitFor({ state: "visible" });

    // 1. The composer names the pi tier and its model.
    const trigger = page.locator("[data-model-trigger]");
    await until(async () => textOf(trigger), (t) => t.includes("fake-balanced"));
    const label = await textOf(trigger);
    check("the composer shows the pi chat's tier and model, with no Claude model name", /Balanced · fake-balanced/.test(label) && !/Opus|Fable|Sonnet/.test(label), label);
    check("a pi chat has no Claude autonomy picker", (await page.locator('[data-picker="Autonomy"]').count()) === 0);
    await shot("u10-composer.png");

    await trigger.click();
    const rows = page.locator('[role="option"][data-engine="pi"]');
    const rowText = (await rows.allInnerTexts()).join(" | ");
    check("the picker lists every tier with its model and provider", (await rows.count()) === 3 && /keyed-1[\s\S]*Frontier · keyed/.test(rowText) && /fake-economy[\s\S]*Economy · fake/.test(rowText), rowText);
    await rows.filter({ hasText: "fake-balanced" }).hover();
    check("a model that cannot think says so instead of offering levels", await visible(page.locator('[data-model-card="balanced"]', { hasText: "without a thinking step" })));
    await rows.filter({ hasText: "keyed-1" }).hover();
    const levels = await page.locator('[data-model-card="frontier"] [role="radio"]').allInnerTexts();
    check("a thinking model offers only the levels it supports", levels.join() === "Low,Medium,High", levels);
    await shot("u10-picker.png");
    await rows.filter({ hasText: "fake-economy" }).click();
    await until(async () => (await getChat(chatId)).modelTier, (t) => t === "economy");
    await say(chatId, "#ack five");
    check("picking Economy in the composer makes the next run ask for the economy model", lastModel() === "fake-economy" && /Economy · fake-economy/.test(await textOf(trigger)), { model: lastModel(), label: await textOf(trigger) });

    // 2. Settings → Models, reached from the picker.
    await trigger.click();
    await page.getByRole("button", { name: "Edit tiers" }).click();
    const cards = page.locator("[data-tier-card]");
    check(
      "Settings → Models shows the three tiers and how the free local model is started",
      (await visible(cards.first())) && (await cards.count()) === 3 && (await visible(page.locator("[data-models-intro]", { hasText: "scripts/model-server.sh" }))),
    );
    const frontier = page.locator('[data-tier-card="frontier"]');
    const keyBox = frontier.getByLabel("API key");
    check(
      "a saved key is shown as saved, its box stays empty, and the key is nowhere in the page",
      (await visible(frontier.locator('[data-key-state="saved"]'))) && (await keyBox.inputValue()) === "" && (await keyBox.getAttribute("placeholder")) === "Blank keeps the saved key" && !(await page.content()).includes(SECRET),
    );
    await shot("u10-settings.png");

    const economy = page.locator('[data-tier-card="economy"]');
    await economy.getByLabel("Model ID").fill("fake-econ-2");
    await economy.getByRole("button", { name: "Save changes" }).click();
    const savedView = await until(getModels, (v) => tierOf(v, "economy").model === "fake-econ-2");
    check("Save writes the edit", tierOf(savedView, "economy").model === "fake-econ-2" && readFile().tiers.economy.model === "fake-econ-2");
    await economy.getByRole("button", { name: "Test" }).click();
    check("Test on a working tier reports the answer", await visible(economy.locator('[data-test-result="ok"]', { hasText: "Answered in" }), 25_000), await textOf(economy.locator('[role="status"]')));

    const balanced = page.locator('[data-tier-card="balanced"]');
    const fileBefore = JSON.stringify(readFile());
    await balanced.getByLabel("Base URL").fill(`http://127.0.0.1:${deadPort}/v1`);
    await balanced.getByRole("button", { name: "Test" }).click();
    check("Test on a dead endpoint reports that it did not answer", await visible(balanced.locator('[data-test-result="failed"]', { hasText: "Did not answer" }), 25_000), await textOf(balanced.locator('[role="status"]')));
    await economy.screenshot({ path: join(SHOTS, "u10-test-working.png") });
    await balanced.screenshot({ path: join(SHOTS, "u10-test-dead.png") });
    await balanced.getByRole("button", { name: "Cancel" }).click();
    check("testing an unsaved edit leaves models.json as it was", JSON.stringify(readFile()) === fileBefore);

    await openChatTab(chatId);
    await say(chatId, "#ack six");
    check("the chat's next run uses the model saved in Settings", lastModel() === "fake-econ-2", lastModel());

    // 3. Update rows in words.
    await say(chatId, "#u3-bg");
    const scoutRow = page.locator('[data-update-row="completed"]', { hasText: "Scout finished" });
    check(
      "a background specialist's update reads as Scout finished with its output and Scout's avatar",
      (await visible(scoutRow, 30_000)) && /Scout finished\s*· SCOUT-FOUND-7/.test(await textOf(scoutRow)) && (await scoutRow.locator('[role="img"][aria-label="Scout"]').count()) === 1,
      await textOf(page.locator("[data-update-rows]")),
    );
    await say(chatId, "#u3-task");
    const taskRow = page.locator('[data-update-row="completed"]', { hasText: "Task tidy-notes finished" });
    check("a task's update reads as Task tidy-notes finished with its output", (await visible(taskRow, 30_000)) && /TASK-DONE-9/.test(await textOf(taskRow)), await textOf(page.locator("[data-update-rows]").last()));
    await http("POST", url(`/api/runs/${chatId}/notify`), { line: 'agent-update agent=critic status=failed run=run-00000000 error="the model refused the brief"' });
    const failedRow = page.locator('[data-update-row="failed"]', { hasText: "Critic failed" });
    check("a failed update reads as Critic failed with its error", (await visible(failedRow, 20_000)) && /the model refused the brief/.test(await textOf(failedRow)));
    await idle(chatId);
    await shot("u10-update-rows.png");
    await scoutRow.scrollIntoViewIfNeeded();
    await shot("u10-update-row-scout.png");

    await scoutRow.click();
    check(
      "clicking Scout's update opens Scout's run as a tab, with Scout's reply in it",
      (await visible(page.locator("[data-run-page]", { hasText: "SCOUT-FOUND-7" }))) && (await visible(page.locator('[data-work-area] [title="Scout"]'))),
    );
    await openChatTab(chatId);
    await taskRow.click();
    check(
      "clicking the task's update opens the task's run, with its report in it",
      (await visible(page.locator("[data-run-page]", { hasText: "TASK-DONE-9" }))) && (await visible(page.locator('[data-work-area] [title="Engineer: tidy-notes"]'))),
    );
    await shot("u10-run-from-update.png");

    check("no console errors", errors.length === 0, errors);
    console.log(`screenshots: ${SHOTS}`);
  } finally {
    await browser.close();
  }
}

await finish();
