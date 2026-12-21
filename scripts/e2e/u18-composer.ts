// U18: the composer as laid out. Over HTTP: attachments saved into the workspace and refused outside it, the
// note the model reads, images reaching a model that takes images and staying away from one that does not, pi's plan
// mode narrowing the tools, the goal's pause, and a Claude Code turn carrying the note and plan mode (stub claude). In
// headless Chromium against the production build: the status slot's Goal and Plan rows, Crew control and Swarm control in the
// tray, attaching a file, the one model picker switching engine and tier, mode and autonomy reaching the run, the
// empty chat's hero, and no console errors.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatSession, CrewRun, MessageAttachment, ModelsView, Workspace } from "../../shared/types.js";
import { check, finish, http, loadPlaywright, makeWorkspace, PORTS, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U18_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u18-screens");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const playwright = process.env.U18_SKIP_BROWSER === "1" ? "skipped by U18_SKIP_BROWSER=1" : await loadPlaywright();
if (typeof playwright !== "string" && process.env.U18_SKIP_BUILD !== "1") {
  const build = spawnSync(join(ROOT, "node_modules", ".bin", "vite"), ["build", "--logLevel", "error"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error("vite build failed");
}

const scratch = mkdtempSync(join(tmpdir(), "kestrel-u18-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
mkdirSync(join(scratch, "bin"));
const stub = join(scratch, "bin", "claude");
writeFileSync(stub, `#!/bin/sh\nexec "${process.execPath}" "${join(ROOT, "scripts", "e2e", "stub-claude.mjs")}" "$@"\n`, { mode: 0o755 });
const stubLog = join(scratch, "stub-claude.jsonl");
Object.assign(process.env, { KESTREL_CLAUDE_BIN: stub, PATH: `${join(scratch, "bin")}:${process.env.PATH}`, STUB_CLAUDE_LOG: stubLog, KESTREL_DISPATCH_INTERVAL_MS: "100" });

const stack = await startStack();
const url = (path: string) => `${stack.api}${path}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(150);
    value = await read();
  }
  return value;
}

const wsPath = makeWorkspace({ "notes.txt": "beta\nalpha\n" });
const ws = (await http<{ workspace: Workspace }>("POST", url("/api/workspaces"), { path: wsPath })).body.workspace;
const getChat = async (id: string) => (await http<{ chat: ChatSession & { running: boolean } }>("GET", url(`/api/chats/${id}`))).body.chat;
const newChat = async (body: Record<string, unknown> = {}) => (await http<{ chat: ChatSession }>("POST", url(`/api/workspaces/${ws.id}/chats`), body)).body.chat.id;
const send = (chatId: string, body: Record<string, unknown>) => http<{ error?: string }>("POST", url(`/api/chats/${chatId}/messages`), body);
const lastRequest = () => stack.fakeRequests().at(-1);
const lastUser = () => {
  const users = (lastRequest()?.messages ?? []).filter((m) => m.role === "user");
  return users.at(-1);
};
const stubRuns = () => (existsSync(stubLog) ? readFileSync(stubLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; prompt: string }) : []);
async function idle(chatId: string, timeoutMs = 30_000): Promise<ChatSession> {
  let quiet = 0;
  await until(async () => ((await getChat(chatId)).running ? (quiet = 0) : ++quiet), (n) => n >= 5, timeoutMs);
  return getChat(chatId);
}
async function upload(name: string, bytes: Buffer): Promise<{ status: number; attachment?: MessageAttachment; error?: string }> {
  const res = await fetch(url(`/api/workspaces/${ws.id}/attachments?name=${encodeURIComponent(name)}`), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(bytes) });
  return { status: res.status, ...((await res.json()) as object) };
}

{
  const csv = Buffer.from("id,score\n1,0.9\n");
  const saved = await upload("scores.csv", csv);
  const onDisk = saved.attachment ? readFileSync(join(wsPath, saved.attachment.path)) : null;
  check(
    "an upload lands in the workspace's attachments folder, byte for byte, typed by its name",
    saved.status === 201 && /^\.kestrel\/attachments\/[\w-]+\/scores\.csv$/.test(saved.attachment?.path ?? "") && onDisk?.equals(csv) === true && saved.attachment?.mime === "text/csv",
    saved,
  );
  const sneaky = await upload("../../escape.txt", Buffer.from("x"));
  check("a name with ../ is cut to its last part and stays in the folder", sneaky.status === 201 && /^\.kestrel\/attachments\/[\w-]+\/escape\.txt$/.test(sneaky.attachment?.path ?? "") && !existsSync(join(wsPath, "..", "escape.txt")), sneaky);
  check("an empty upload is refused", (await upload("empty.txt", Buffer.alloc(0))).status === 400);

  const chat = await newChat();
  const sent = await send(chat, { prompt: "#ack look at this", attachments: [saved.attachment!.path] });
  let stored = await idle(chat);
  const owner = stored.messages.find((m) => m.role === "user");
  const seen = lastRequest()?.userTexts.at(-1) ?? "";
  check(
    "the model reads the owner's words, then a note naming the file's workspace path",
    sent.status === 202 && seen.startsWith("#ack look at this") && seen.includes(saved.attachment!.path) && /attached a file, copied into the workspace/.test(seen),
    seen,
  );
  check("the stored message keeps the owner's words alone and the attachment as data", owner?.text === "#ack look at this" && owner.attachments?.[0]?.path === saved.attachment!.path && owner.attachments[0].size === csv.length, owner);

  for (const bad of ["notes.txt", ".kestrel/attachments/../notes.txt", ".kestrel/attachments/x/../../notes.txt"]) {
    const refused = await send(chat, { prompt: "#ack no", attachments: [bad] });
    check(`a path outside the attachments folder is refused (${bad})`, refused.status === 400, refused);
  }
  const outside = join(scratch, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(outside, join(wsPath, ".kestrel", "attachments", "linked"));
  const linked = await send(chat, { prompt: "#ack no", attachments: [".kestrel/attachments/linked/secret.txt"] });
  check("an attachment reached through a link out of the workspace is refused", linked.status === 400, linked);

  const image = await upload("pixel.png", PNG);
  await send(chat, { prompt: "#ack see the picture", attachments: [image.attachment!.path] });
  stored = await idle(chat);
  const textOnly = lastUser();
  check(
    "a model that takes no images gets the note but no picture",
    Array.isArray(textOnly?.content) ? !textOnly.content.some((p) => p.type === "image_url") : typeof textOnly?.content === "string",
    textOnly,
  );

  const modelsFile = join(stack.home, "models.test.json");
  const file = JSON.parse(readFileSync(modelsFile, "utf8"));
  file.providers.fake.models.push({ ...file.providers.fake.models[0], id: "fake-vision", name: "Fake vision", input: ["text", "image"] });
  writeFileSync(modelsFile, JSON.stringify(file));
  const saveTier = await http<ModelsView>("PUT", url("/api/models/tiers/frontier"), { provider: "fake", model: "fake-vision" });
  check("the models view says which tier's model takes images", saveTier.body.tiers?.find((t) => t.tier === "frontier")?.images === true && saveTier.body.tiers.find((t) => t.tier === "balanced")?.images === false, saveTier.body.tiers);
  await send(chat, { prompt: "#ack see it now", attachments: [image.attachment!.path], modelTier: "frontier" });
  await idle(chat);
  const vision = lastUser();
  const picture = Array.isArray(vision?.content) ? (vision.content as Array<{ type: string; image_url?: { url: string } }>).find((p) => p.type === "image_url") : undefined;
  check(
    "a model that takes images gets the attached picture as image input",
    lastRequest()?.model === "fake-vision" && picture?.image_url?.url === `data:image/png;base64,${PNG.toString("base64")}`,
    { model: lastRequest()?.model, content: vision?.content },
  );

  const solo = await newChat();
  const only = await send(solo, { prompt: "", attachments: [saved.attachment!.path] });
  const soloChat = await idle(solo);
  check("a message of attachments alone is sent, and names the chat after the file", only.status === 202 && soloChat.title === "scores.csv" && soloChat.messages[0]?.text === "", { only, title: soloChat.title });
}

{
  const chat = await newChat();
  await send(chat, { prompt: "#ack plan this", permissionMode: "plan" });
  const planned = await idle(chat);
  const tools = lastRequest()?.tools ?? [];
  check(
    "plan mode leaves a pi run only the tools that read, ask and plan",
    tools.includes("read") && tools.includes("update_plan") && tools.includes("ask_user") && !["bash", "write", "edit", "python", "agents", "tasks"].some((t) => tools.includes(t)),
    tools,
  );
  check(
    "plan mode tells the model, and the stored message stays the owner's words",
    /Plan mode is on/.test(lastRequest()?.userTexts.at(-1) ?? "") && planned.messages.find((m) => m.role === "user")?.text === "#ack plan this",
    lastRequest()?.userTexts.at(-1),
  );
  await send(chat, { prompt: "#ack act now", permissionMode: "acceptEdits" });
  await idle(chat);
  const back = lastRequest()?.tools ?? [];
  check("switching back to act gives the run its full tools", ["bash", "write", "edit", "python", "agents"].every((t) => back.includes(t)) && !/Plan mode is on/.test(lastRequest()?.userTexts.at(-1) ?? ""), back);
}

{
  const chat = await newChat();
  await send(chat, { prompt: "#goal-create" });
  const waiting = await until(() => getChat(chat), (c) => c.goal?.status === "waiting" && !c.running, 30_000);
  check("a goal that stopped making progress reads waiting", waiting.goal?.status === "waiting", waiting.goal);
  const paused = await http<{ goal: ChatSession["goal"] }>("POST", url(`/api/chats/${chat}/goal`), { op: "pause" });
  check("pause stops the goal with the owner's reason", paused.status === 200 && paused.body.goal?.status === "paused" && paused.body.goal.pausedReason === "You paused the goal.", paused.body);
  await send(chat, { prompt: "#ack still there?" });
  await idle(chat);
  check("a message to a paused goal's chat does not wake the goal", (await getChat(chat)).goal?.status === "paused", (await getChat(chat)).goal);
  const resumed = await http<{ goal: ChatSession["goal"] }>("POST", url(`/api/chats/${chat}/goal`), { op: "resume" });
  check("resume makes it active again", resumed.body.goal?.status === "active", resumed.body);
  await idle(chat);
  const dropped = await http<{ goal: ChatSession["goal"] }>("POST", url(`/api/chats/${chat}/goal`), { op: "drop" });
  check("drop clears it", dropped.body.goal?.status === "dropped", dropped.body);
  check("an unknown goal op is refused", (await http("POST", url(`/api/chats/${chat}/goal`), { op: "nap" })).status === 400);
}

{
  const chat = await newChat({ engine: "claude-code" });
  const att = (await upload("brief.md", Buffer.from("# Brief\n"))).attachment!;
  const sent = await send(chat, { prompt: "hello there", attachments: [att.path], permissionMode: "plan", modelTier: "frontier" });
  const stored = await idle(chat);
  const run = stubRuns().at(-1);
  const flag = (name: string) => run?.args[run.args.indexOf(name) + 1];
  check(
    "a Claude Code turn gets the same note, and plan mode and the tier reach claude's flags",
    sent.status === 202 && run?.prompt.startsWith("hello there") === true && run.prompt.includes(att.path) && flag("--permission-mode") === "plan" && flag("--model") === "fable",
    { prompt: run?.prompt, args: run?.args },
  );
  check("the Claude Code chat stores the words and the attachment", stored.messages[0]?.text === "hello there" && stored.messages[0]?.attachments?.[0]?.path === att.path, stored.messages[0]);

  await http("POST", `http://127.0.0.1:${PORTS.bridge}/api/ext/goal`, { chatId: chat, op: "set", objective: "Write the brief" });
  const paused = await http<{ goal: ChatSession["goal"] }>("POST", url(`/api/chats/${chat}/goal`), { op: "pause" });
  check("a Claude Code chat's goal pauses too", paused.body.goal?.status === "paused" && (await getChat(chat)).goal?.status === "paused", paused.body);
  await http("POST", url(`/api/chats/${chat}/goal`), { op: "drop" });
}

if (typeof playwright === "string") {
  console.log(`SKIP browser part: ${playwright}. Only the HTTP half was checked.`);
} else {
  mkdirSync(SHOTS, { recursive: true });
  type Pw = any;
  const browser = await playwright.chromium.launch({ executablePath: playwright.executablePath });
  const page: Pw = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const errors: string[] = [];
  page.on("console", (m: Pw) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e: Error) => errors.push(e.message));
  try {
    const visible = async (locator: Pw, timeout = 20_000) => locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
    const gone = async (locator: Pw, timeout = 10_000) => locator.first().waitFor({ state: "hidden", timeout }).then(() => true, () => false);
    const textOf = async (locator: Pw) => ((await locator.count()) ? ((await locator.first().innerText()) as string) : "");
    const shot = (name: string) => page.screenshot({ path: join(SHOTS, name) });
    const known = new Set<string>();
    const listChats = async () => (await http<{ chats: Array<{ id: string }> }>("GET", url(`/api/workspaces/${ws.id}/chats`))).body.chats;
    for (const c of await listChats()) known.add(c.id);

    async function openNewChat(): Promise<string> {
      await page.getByRole("button", { name: "New chat" }).first().click();
      const chats = await until(listChats, (cs) => cs.some((c) => !known.has(c.id)));
      const id = chats.find((c) => !known.has(c.id))!.id;
      known.add(id);
      await page.locator(`[data-chat="${id}"] textarea`).waitFor({ state: "visible" });
      return id;
    }
    async function say(chatId: string, text: string): Promise<void> {
      await idle(chatId);
      const before = (await getChat(chatId)).messages.length;
      const box = page.locator("textarea").first();
      await box.fill(text);
      await box.press("Enter");
      await until(async () => (await getChat(chatId)).messages.length, (n) => n > before);
    }
    const tray = page.locator("[data-composer]");
    const modelTrigger = page.locator("[data-model-trigger]");
    const picker = (title: string) => page.locator(`[data-picker="${title}"]`);
    const choose = async (title: string, id: string) => {
      await picker(title).click();
      await page.locator(`[role="listbox"][aria-label="${title}"] [data-choice="${id}"]`).click();
    };

    await page.goto(`${stack.api}/`);
    const empty = await openNewChat();
    const hero = page.locator("[data-hero-avatar] [data-agent-face]");
    check(
      "an empty chat shows the lead's face as the hero above the tray, its silhouette and two eyes",
      (await visible(hero)) && (await hero.locator("path").count()) === 1 && (await hero.locator("rect").count()) === 2 && (await hero.getAttribute("aria-label")) === "Kestrel",
    );
    check(
      "the empty tray holds the textarea and a row with attach and send, and no footer row",
      (await visible(tray.getByRole("button", { name: "Attach files" }))) && (await visible(tray.getByRole("button", { name: "Send" }))) && (await tray.locator("[data-composer-footer]").count()) === 0,
    );
    check(
      "the pickers row reads the model, This Mac and the mode; a pi chat has no autonomy picker",
      (await modelTrigger.getAttribute("data-engine-trigger")) === "pi" && (await visible(page.locator("[data-environment-trigger]"))) && (await visible(picker("Mode"))) && (await picker("Autonomy").count()) === 0,
    );
    await sleep(500);
    await shot("u18-empty.png");

    await modelTrigger.click();
    check(
      "the model picker lists Kestrel's tiers and Claude Code's models in one list",
      (await page.locator('[role="option"][data-engine="pi"]').count()) === 3 && (await page.locator('[role="option"][data-engine="claude-code"]').count()) === 3,
    );
    await page.locator('[role="option"][data-engine="claude-code"][data-tier="balanced"]').hover();
    await sleep(300);
    await shot("u18-model-picker.png");
    await page.locator('[role="option"][data-engine="claude-code"][data-tier="frontier"]').click();
    const switched = await until(() => getChat(empty), (c) => c.engine === "claude-code" && c.modelTier === "frontier");
    check(
      "picking a Claude Code model in an empty chat moves the chat to that engine and tier",
      switched.engine === "claude-code" && switched.modelTier === "frontier" && /Claude Code · Fable/.test(await textOf(modelTrigger)) && (await modelTrigger.getAttribute("data-engine-trigger")) === "claude-code",
      { engine: switched.engine, tier: switched.modelTier, label: await textOf(modelTrigger) },
    );
    check("a Claude Code chat gets the autonomy picker", await visible(picker("Autonomy")));
    await choose("Mode", "plan");
    await until(() => getChat(empty), (c) => c.permissionMode === "plan");
    check("Plan sets plan mode and holds autonomy back", (await getChat(empty)).permissionMode === "plan" && (await picker("Autonomy").isDisabled()));
    await choose("Mode", "act");
    await until(() => getChat(empty), (c) => c.permissionMode !== "plan");
    await choose("Autonomy", "auto");
    await until(() => getChat(empty), (c) => c.permissionMode === "auto");
    const runsBefore = stubRuns().length;
    await say(empty, "hello from the pickers");
    await idle(empty);
    const ccRun = stubRuns()[runsBefore];
    const ccFlag = (name: string) => ccRun?.args[ccRun.args.indexOf(name) + 1];
    check("the next run uses the engine, tier and autonomy picked", ccFlag("--model") === "fable" && ccFlag("--permission-mode") === "auto", ccRun?.args);
    await modelTrigger.click();
    check(
      "once the chat has a message, the other engine's group says why it can't be picked",
      /This chat runs on Claude Code\. Start a new chat to use Kestrel\./.test(await textOf(page.locator('[data-engine-locked="pi"]'))) && (await page.locator('[role="option"][data-engine="pi"]').count()) === 0,
    );
    await page.keyboard.press("Escape");
    await say(empty, '#cc-tool update_plan {"plan":[{"step":"Read the brief","status":"completed"},{"step":"Write the outline","status":"in_progress"}]}');
    await idle(empty);
    const ccPlan = tray.locator("[data-plan-row]");
    check("a Claude Code chat's update_plan call shows in the Plan row", (await visible(ccPlan)) && /Step 2\s*Write the outline/.test(await textOf(ccPlan)) && (await textOf(ccPlan.locator("[data-plan-count]"))) === "1/2", await textOf(ccPlan));
    await say(empty, "#cc-agent critic 3 Review the outline");
    await tray.getByRole("button", { name: "Crew control" }).click();
    const ccCritic = page.locator('[data-crew-control] [data-crew-unit="critic"]');
    check(
      "a Claude Code subagent shows in Crew control, with no tab to open because it has no Kestrel session",
      (await until(async () => ccCritic.getAttribute("data-state"), (st) => st === "working" || st === "ready")) !== "idle" && /no transcript tab/.test((await ccCritic.getAttribute("title")) ?? ""),
      { state: await ccCritic.getAttribute("data-state"), title: await ccCritic.getAttribute("title") },
    );
    await page.keyboard.press("Escape");

    const filesChat = await openNewChat();
    await modelTrigger.click();
    await page.locator('[role="option"][data-engine="pi"][data-tier="balanced"]').click();
    await until(() => getChat(filesChat), (c) => c.modelTier === "balanced");
    await page.locator("[data-attach-input]").setInputFiles([
      { name: "data.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") },
      { name: "pixel.png", mimeType: "image/png", buffer: PNG },
    ]);
    const csvChip = tray.locator('[data-attachment-chip="data.csv"]');
    await until(async () => csvChip.getAttribute("data-status"), (s) => s === "ready");
    check(
      "attaching shows a file chip and an image thumbnail, and says this model won't see the picture",
      (await csvChip.getAttribute("data-status")) === "ready" && (await visible(tray.locator('[data-attachment-image="pixel.png"] img'))) && /doesn't take images/.test(await textOf(tray.locator("[data-attachment-notice]"))),
    );
    await shot("u18-attachments.png");
    await say(filesChat, "#ack with the files");
    const filesStored = await idle(filesChat);
    const sentFiles = filesStored.messages[0]?.attachments ?? [];
    const csvPath = sentFiles.find((a) => a.name === "data.csv")?.path ?? "";
    const seen = stack.fakeRequests().at(-1)?.userTexts.at(-1) ?? "";
    check(
      "sending puts the files in the workspace and the model request names them",
      sentFiles.length === 2 && existsSync(join(wsPath, csvPath)) && readFileSync(join(wsPath, csvPath), "utf8") === "a,b\n1,2\n" && seen.includes(csvPath),
      { sentFiles, seen },
    );
    const sentThumb = page.locator('[data-message-attachments] [data-attachment-image="pixel.png"] img');
    await visible(sentThumb);
    check(
      "the sent message shows the file chip and the image, loaded from the workspace",
      (await visible(page.locator('[data-message-attachments] [data-attachment-chip="data.csv"]'))) && (await sentThumb.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth === 1)),
    );
    check("the composer is empty again after sending", (await tray.locator("[data-attachment-strip]").count()) === 0);
    const dataTransfer = await page.evaluateHandle(`(() => { const dt = new DataTransfer(); dt.items.add(new File(["dropped"], "dropped.txt", { type: "text/plain" })); return dt; })()`);
    const pane = `[data-chat="${filesChat}"]`;
    await page.dispatchEvent(pane, "dragenter", { dataTransfer });
    await page.dispatchEvent(pane, "dragover", { dataTransfer });
    check("dragging files over the chat shows the drop overlay", await visible(page.locator("[data-drop-overlay]")));
    await page.dispatchEvent(pane, "drop", { dataTransfer });
    const dropped = tray.locator('[data-attachment-chip="dropped.txt"]');
    check("dropping attaches the file and hides the overlay", (await visible(dropped)) && (await gone(page.locator("[data-drop-overlay]"))));
    await dropped.hover();
    await dropped.getByRole("button", { name: "Remove dropped.txt" }).click();
    check("a chip's remove button takes it off", await gone(dropped));

    await choose("Mode", "plan");
    await until(() => getChat(filesChat), (c) => c.permissionMode === "plan");
    await say(filesChat, "#ack in plan mode");
    await idle(filesChat);
    const planTools = stack.fakeRequests().at(-1)?.tools ?? [];
    check("Plan picked in a pi chat's composer reaches the run: no bash, write or edit", planTools.includes("read") && !planTools.some((t) => ["bash", "write", "edit"].includes(t)), planTools);
    await choose("Mode", "act");

    const chat = await openNewChat();
    const objective = "**Outcome:** a tidy notes file, sorted A to Z\\n\\nSort `notes.txt` and say why the order helps.";
    await say(chat, `#u4b-call goal {"op":"create","objective":"${objective}"}`);
    await until(() => getChat(chat), (c) => c.goal?.status === "waiting" && !c.running, 30_000);
    const steps = Array.from({ length: 18 }, (_, i) => ({ step: `Step ${i + 1} of the tidy-up: ${i === 17 ? "write the summary" : "sort a section"}`, status: i < 17 ? "completed" : "in_progress" }));
    await say(chat, `#u4b-call update_plan ${JSON.stringify({ plan: steps })}`);
    await idle(chat);
    const goalRow = tray.locator("[data-goal-row]");
    const planRow = tray.locator("[data-plan-row]");
    await visible(planRow);
    const goalText = await textOf(goalRow);
    check(
      "the Goal row sits in the tray: status, the objective as plain words, and its active time",
      (await goalRow.getAttribute("data-goal-row")) === "waiting" && /Goal\s*Waiting/.test(goalText) && goalText.includes("Outcome: a tidy notes file, sorted A to Z") && !goalText.includes("**") && /^\d\d:\d\d:\d\d$/.test(await goalRow.locator("[data-goal-time]").evaluate((el: HTMLElement) => el.textContent ?? "")),
      goalText,
    );
    const bar = planRow.locator("[data-plan-bar] > span");
    check(
      "the Plan row shows the current step, a segment per step and the count",
      /Step 18/.test(await textOf(planRow)) && (await textOf(planRow)).includes("write the summary") && (await bar.count()) === 18 && (await planRow.locator('[data-plan-bar] > [data-step="completed"]').count()) === 17 && (await textOf(planRow.locator("[data-plan-count]"))) === "17/18",
      await textOf(planRow),
    );
    await planRow.getByRole("button", { name: "Show plan" }).click();
    check("the plan opens to every step", (await planRow.locator("[data-plan-steps] li").count()) === 18);
    await sleep(400);
    await shot("u18-plan-open.png");
    await planRow.getByRole("button", { name: "Hide plan" }).click();
    await goalRow.getByRole("button", { name: "Show goal" }).click();
    check("the goal opens to its whole objective, rendered", (await textOf(goalRow.locator("[data-goal-detail]"))).includes("Sort notes.txt and say why the order helps."));
    await goalRow.getByRole("button", { name: "Hide goal" }).click();
    await goalRow.getByRole("button", { name: /^Pause goal/ }).click();
    await until(async () => goalRow.getAttribute("data-goal-row"), (s) => s === "paused");
    check("Pause pauses the goal and offers Resume", (await getChat(chat)).goal?.status === "paused" && (await visible(goalRow.getByRole("button", { name: "Resume goal" }))));

    await say(chat, "#u6b-bg");
    await say(chat, "#u17-bg-critic 14");
    const footer = tray.locator("[data-composer-footer]");
    const stack3 = footer.locator("[data-crew-stack] [data-agent-face]");
    await until(async () => stack3.count(), (n) => n >= 4, 20_000);
    const pill = await textOf(footer.locator("[data-crew-pill]"));
    check(
      "after a dispatch the footer's Crew control stacks the working crew's faces and counts them",
      (await stack3.count()) === 4 && /\+\d|active/.test(`${await textOf(footer.getByRole("button", { name: "Crew control" }))}`) && /\d+ active/.test(pill),
      { faces: await stack3.count(), pill },
    );
    check("the Swarm control chip sits in the tray's footer row, right of Crew control", await visible(footer.getByRole("button", { name: "Swarm control" })));
    await sleep(600);
    await shot("u18-populated.png");

    await footer.getByRole("button", { name: "Crew control" }).click();
    const popover = page.locator("[data-crew-control]");
    check(
      "Crew control lists every unit with its state: the lead leading, Critic working",
      (await visible(popover.getByText("6 units"))) && (await popover.locator('[data-crew-unit="main"]').getAttribute("data-state")) !== "idle" && (await popover.locator('[data-crew-unit="critic"]').getAttribute("data-state")) === "working",
      await textOf(popover),
    );
    await popover.getByRole("button", { name: "Message Critic" }).click();
    const box = popover.getByRole("textbox", { name: "Message Critic" });
    await box.fill("Also check the sample size #u17-heard SAMPLE");
    await box.press("Enter");
    check("a message from the popover steers the running specialist", await visible(popover.getByText("Steered Critic")));
    const steered = await until(
      async () => stack.fakeRequests().some((r) => r.userTexts.some((t) => t.includes("From Tester:") && t.includes("check the sample size"))),
      Boolean,
    );
    check("the specialist's session receives it, signed by the owner", steered);
    await shot("u18-crew-popover.png");
    const critic = (await http<{ runs: CrewRun[] }>("GET", url(`/api/runs?parentId=${chat}`))).body.runs.find((r) => r.agentId === "critic")!;
    await popover.locator('[data-crew-unit="critic"]').click();
    check("a unit's row opens its run in a tab", await visible(page.locator(`[data-run-page="${critic.sessionId}"]`)));

    check("no console errors", errors.length === 0, errors);
  } catch (err) {
    await page.screenshot({ path: join(SHOTS, "u18-failure.png") }).catch(() => {});
    console.log(`console errors so far: ${JSON.stringify(errors).slice(0, 1500)}`);
    throw err;
  } finally {
    await browser.close();
  }
}

await finish();
