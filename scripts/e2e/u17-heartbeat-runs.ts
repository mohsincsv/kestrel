// U17: the Heartbeat tab and messages to crew runs. The bridge half runs over HTTP: the trigger routes validate and
// write only a trigger's two files, and an owner's message steers a running specialist or task, starts a new run of a
// finished persistent specialist, and is refused with a reason elsewhere. With playwright installed, headless Chromium
// then drives the production build: a trigger made in the Heartbeat tab, edited, refused, switched off and logged, and
// the run tab's composer steering Critic and following up after it finished.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunMessageReceipt } from "../../shared/run-messages.js";
import type { TriggerFiles, TriggersPage, TriggerView } from "../../shared/triggers.js";
import type { Channel, ChatSession, ConversationMessage, CrewRun, Delivery, RunProjection, Workspace } from "../../shared/types.js";
import { check, finish, http, loadPlaywright, makeWorkspace, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U17_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u17-screens");

const playwright = await loadPlaywright();
if (typeof playwright !== "string" && process.env.U17_SKIP_BUILD !== "1") {
  const build = spawnSync(join(ROOT, "node_modules", ".bin", "vite"), ["build", "--logLevel", "error"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error("vite build failed");
}

Object.assign(process.env, { KESTREL_TRIGGER_TICK_MS: "300", KESTREL_DISPATCH_INTERVAL_MS: "50", KESTREL_DISPATCH_CONCURRENCY: "4" });
const stack = await startStack();
const url = (path: string) => `${stack.api}${path}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(read: () => T | Promise<T>, ok: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(100);
    value = await read();
  }
  return value;
}

const wsDir = makeWorkspace({ "README.md": "heartbeat and run tabs\n" });
const ws: Workspace = (await http("POST", url("/api/workspaces"), { path: wsDir })).body.workspace;
const channel = async (name: string, members: string[]) => (await http<{ channel: Channel }>("POST", url(`/api/workspaces/${ws.id}/channels`), { name, members })).body.channel;
const post = async (ch: Channel, body: string) => (await http<{ message: ConversationMessage }>("POST", url(`/api/channels/${ch.id}/messages`), { body })).body.message;
const wakesOf = async (messageId: string) =>
  (await http<{ deliveries: Delivery[] }>("GET", url(`/api/messages/${messageId}/deliveries`))).body.deliveries.filter((d) => d.kind === "trigger");
const triggers = (agent: string) => http<TriggersPage>("GET", url(`/api/workspaces/${ws.id}/triggers?agent=${agent}`));
const triggerUrl = (agent: string, name: string) => url(`/api/workspaces/${ws.id}/triggers/${agent}/${name}`);
const folder = (agent: string, name: string) => join(wsDir, ".kestrel", "agents", agent, "triggers", name);
const fileOf = (agent: string, name: string, file: string) => (existsSync(join(folder(agent, name), file)) ? readFileSync(join(folder(agent, name), file), "utf8") : null);
const LOG = join(stack.home, "triggers", "log.jsonl");
const logOf = (trigger: string) => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { trigger: string; result: string; event: string }) : []).filter((l) => l.trigger === trigger);

const meta = (lines: string[]) => `---\n${lines.join("\n")}\n---\n\nwatch\n`;
const wakeOn = (marker: string, word: string) => `export async function check(event, ctx) {
  if (event.type !== "message" || !event.body.includes(${JSON.stringify(marker)})) return null;
  return { wake: true, reason: "#u9-say ${word}" };
}
`;

// 1. The trigger routes.
const ops = await channel("ops", ["analyst"]);
const empty = await triggers("analyst");
check("an agent with no triggers lists none, and the runner is on", empty.status === 200 && empty.body.triggers.length === 0 && empty.body.runnerOn === true, empty.body);

const create = (body: Record<string, unknown>) => http<{ trigger?: TriggerView; error?: string }>("POST", url(`/api/workspaces/${ws.id}/triggers`), body);
const good = { agentId: "analyst", name: "ops-watch", meta: meta(["on: [message]", 'description: "Watch #ops"']), check: wakeOn("#u17-ops", "ops-ok") };
const badName = await create({ ...good, name: "../escape" });
const badAgent = await create({ ...good, agentId: "nobody" });
const badMeta = await create({ ...good, meta: meta(["every: 10s"]) });
const badCheck = await create({ ...good, check: "   " });
check("a name that is not a trigger name is refused", badName.status === 400 && /not a heartbeat name/.test(badName.body.error ?? ""), badName.body);
check("an agent off the crew is refused", badAgent.status === 400 && /nobody is not on the crew/.test(badAgent.body.error ?? ""), badAgent.body);
check("a TRIGGER.md the runner would refuse is refused with the parser's reason", badMeta.status === 400 && badMeta.body.error === "TRIGGER.md: every is 10s; the shortest is 60s", badMeta.body);
check("an empty check.js is refused", badCheck.status === 400 && /check.js is empty/.test(badCheck.body.error ?? ""), badCheck.body);
check("nothing was written for the refused requests", !existsSync(join(wsDir, ".kestrel", "agents", "analyst", "triggers", "ops-watch")) && !existsSync(join(wsDir, "escape")));

const made = await create(good);
check(
  "a valid heartbeat is written as its two files and listed with its settings",
  made.status === 201 && fileOf("analyst", "ops-watch", "TRIGGER.md") === good.meta && fileOf("analyst", "ops-watch", "check.js") === good.check && made.body.trigger?.settings?.description === "Watch #ops",
  made.body,
);
const again = await create(good);
check("creating it twice answers 409 in the expected words", again.status === 409 && again.body.error === "A heartbeat with this name already exists", again.body);

// A new message trigger starts from the newest message at the runner's next scan, so wait for that before posting.
const CURSOR = join(stack.home, "triggers", "cursor.json");
const runnerReads = () => until(() => (existsSync(CURSOR) ? (JSON.parse(readFileSync(CURSOR, "utf8")) as { seq: number | null }).seq : null), (seq) => typeof seq === "number");
await runnerReads();
const opsPost = await post(ops, "#u17-ops numbers are in");
const woke = await until(() => wakesOf(opsPost.id), (d) => d.length === 1);
const listed = await until(async () => (await triggers("analyst")).body, (p) => p.triggers[0]?.last?.result === "wake");
check("the runner wakes the agent through the new trigger, and the list shows the wake", woke.length === 1 && listed.triggers[0].runner?.wakesThisHour === 1 && listed.log[0]?.result === "wake", listed);

const files = await http<{ files: TriggerFiles }>("GET", triggerUrl("analyst", "ops-watch"));
check("the editor reads both files", files.body.files?.meta === good.meta && files.body.files?.check === good.check, files.body);
const badEdit = await http<{ error?: string }>("PUT", triggerUrl("analyst", "ops-watch"), { meta: meta(["on: [tick]"]) });
check("an edit the runner would refuse is refused and the file keeps its text", badEdit.status === 400 && /on: tick needs every/.test(badEdit.body.error ?? "") && fileOf("analyst", "ops-watch", "TRIGGER.md") === good.meta, badEdit.body);
const edited = await http<{ trigger: TriggerView }>("PUT", triggerUrl("analyst", "ops-watch"), { meta: meta(["on: [message]", "max_wakes_per_hour: 3", 'description: "Watch #ops"']), check: wakeOn("#u17-ops-2", "ops-two") });
check("an edit lands in the files", edited.status === 200 && /max_wakes_per_hour: 3/.test(fileOf("analyst", "ops-watch", "TRIGGER.md") ?? "") && /#u17-ops-2/.test(fileOf("analyst", "ops-watch", "check.js") ?? "") && edited.body.trigger.settings?.maxWakesPerHour === 3, edited.body);
const opsPost2 = await post(ops, "#u17-ops-2 second batch");
check("the runner picks the edited check up", (await until(() => wakesOf(opsPost2.id), (d) => d.length === 1)).length === 1);

const off = await http<{ trigger: TriggerView }>("PATCH", triggerUrl("analyst", "ops-watch"), { enabled: false });
check("switching it off writes enabled: false and keeps the other lines", off.status === 200 && off.body.trigger.settings?.enabled === false && /enabled: false/.test(fileOf("analyst", "ops-watch", "TRIGGER.md") ?? "") && /max_wakes_per_hour: 3/.test(fileOf("analyst", "ops-watch", "TRIGGER.md") ?? ""), off.body);
const logBefore = logOf("ops-watch").length;
const opsPost3 = await post(ops, "#u17-ops-2 while it is off");
await sleep(2000);
check("a switched-off trigger wakes no one and logs nothing", (await wakesOf(opsPost3.id)).length === 0 && logOf("ops-watch").length === logBefore);

const outside = mkdtempSync(join(tmpdir(), "kestrel-u17-outside-"));
symlinkSync(outside, folder("analyst", "linked"));
const linkedPut = await http<{ error?: string }>("PUT", triggerUrl("analyst", "linked"), { meta: good.meta, check: good.check });
check("a trigger folder that is a symbolic link is never written through", linkedPut.status === 400 && /symbolic link/.test(linkedPut.body.error ?? "") && !existsSync(join(outside, "TRIGGER.md")), linkedPut.body);
rmSync(folder("analyst", "linked"));
rmSync(outside, { recursive: true, force: true });
const missing = await http<{ error?: string }>("PUT", triggerUrl("analyst", "nope"), { check: good.check });
check("editing a heartbeat that does not exist answers 404", missing.status === 404, missing.body);

const gone = await http("DELETE", triggerUrl("analyst", "ops-watch"));
check("deleting removes the trigger's folder", gone.status === 200 && !existsSync(folder("analyst", "ops-watch")) && (await triggers("analyst")).body.triggers.length === 0);

// 2. Messages to crew runs.
const newChat = async () => (await http<{ chat: ChatSession }>("POST", url(`/api/workspaces/${ws.id}/chats`), {})).body.chat;
const say = (chatId: string, prompt: string) => http("POST", url(`/api/chats/${chatId}/messages`), { prompt });
const runsOf = async (chatId: string) => (await http<{ runs: CrewRun[] }>("GET", url(`/api/runs?parentId=${chatId}`))).body.runs;
const runOf = async (chatId: string, pred: (r: CrewRun) => boolean) => (await runsOf(chatId)).filter(pred).at(-1);
const projection = async (sessionId: string) => (await http<{ run: RunProjection }>("GET", url(`/api/runs/${sessionId}`))).body.run;
const message = (sessionId: string, text: string) => http<RunMessageReceipt & { error?: string }>("POST", url(`/api/runs/${sessionId}/message`), { text });
const sawUserText = (text: string) => stack.fakeRequests().some((r) => r.userTexts.some((t) => t.includes(text)));

const chat = await newChat();
await say(chat.id, "#u17-bg-critic 4");
const leadSystem = await until(() => stack.fakeRequests().find((r) => r.userTexts.some((t) => t.includes("#u17-bg-critic 4")))?.system ?? "", (sys) => sys.length > 0);
check("the lead's prompt says where triggers live and how to write one", leadSystem.includes("`.kestrel/agents/main/triggers/<name>/TRIGGER.md`") && leadSystem.includes("async function check(event, ctx)"));
const critic = await until(() => runOf(chat.id, (r) => r.agentId === "critic"), (r) => r?.status === "running");
check("Critic is working on a background job", critic?.status === "running", critic);
const steer = await message(critic!.sessionId, "#u17-heard STEER-17");
check("a message to a running specialist is steered in, signed with the owner's name", steer.status === 202 && steer.body.sent === "steer" && steer.body.runId === critic!.id && steer.body.text === "From Tester:\n\n#u17-heard STEER-17", steer.body);
const steered = await until(() => runOf(chat.id, (r) => r.id === critic!.id), (r) => r?.status === "completed");
check("the fake model sees the steer and Critic's report answers it", sawUserText("#u17-heard STEER-17") && /heard STEER-17/.test(steered?.preview ?? ""), steered);
check("the steer shows in Critic's transcript as a message", (await projection(critic!.sessionId)).messages.some((m) => m.role === "user" && m.text === steer.body.text));

const follow = await message(critic!.sessionId, "#u17-heard FOLLOW-17");
check("a message to a finished persistent specialist starts a new run in its session", follow.status === 202 && follow.body.sent === "run" && follow.body.runId !== critic!.id, follow.body);
const followed = await until(() => runOf(chat.id, (r) => r.id === follow.body.runId), (r) => r?.status === "completed");
check("the follow-up run answers in the same session", followed?.sessionId === critic!.sessionId && /heard FOLLOW-17/.test(followed?.preview ?? "") && sawUserText("#u17-heard FOLLOW-17"), followed);
const leadSaw = await until(
  () => stack.fakeRequests().some((r) => r.userTexts.some((t) => t.includes(`run=${follow.body.runId}`) && t.includes("from=owner"))),
  (v) => v,
);
check("the lead hears about the follow-up as an agent update from the owner", leadSaw);

await say(chat.id, "#u17-bg-scout");
const scout = await until(() => runOf(chat.id, (r) => r.agentId === "scout"), (r) => r?.status === "completed");
const scoutMsg = await message(scout!.sessionId, "#u17-heard NEVER");
check("a finished one-off specialist is read-only, and the answer says why", scoutMsg.status === 409 && /one-off job/.test(scoutMsg.body.error ?? ""), scoutMsg.body);

const taskChat = await newChat();
await say(taskChat.id, "#u17-task");
const task = await until(() => runOf(taskChat.id, (r) => r.kind === "task"), (r) => r?.status === "running");
const taskSteer = await message(task!.sessionId, "#u17-heard TASK-STEER-17");
const taskDone = await until(() => runOf(taskChat.id, (r) => r.kind === "task"), (r) => r?.status === "completed");
check("a running task takes a steer too", taskSteer.status === 202 && taskSteer.body.sent === "steer" && /heard TASK-STEER-17/.test(taskDone?.preview ?? ""), { taskSteer: taskSteer.body, taskDone });
const taskAfter = await message(task!.sessionId, "#u17-heard NEVER");
check("a finished task is read-only, and the answer says why", taskAfter.status === 409 && /task has ended/.test(taskAfter.body.error ?? ""), taskAfter.body);
const notRun = await message(chat.id, "hello");
const blank = await message(critic!.sessionId, "   ");
check("a session that is not a crew run is refused, and so is an empty message", notRun.status === 409 && blank.status === 400, { notRun: notRun.body, blank: blank.body });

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
    const gone = async (locator: any, timeout = 20_000) => locator.first().waitFor({ state: "detached", timeout }).then(() => true, () => false);
    const textOf = async (locator: any) => ((await locator.count()) ? ((await locator.first().innerText()) as string) : "");
    const shot = (name: string) => page.screenshot({ path: join(SHOTS, name) });
    /** Runs a step whose request is refused on purpose; the browser logs that one response as an error. */
    const refusedOnPurpose = async (step: () => Promise<boolean>) => {
      const at = errors.length;
      const ok = await step();
      const added = errors.splice(at);
      errors.push(...added.filter((e) => !/status of 400/.test(e)));
      return ok && added.length > 0;
    };
    await page.goto(`${stack.api}/`);

    // 3. The Heartbeat tab: create, wake, edit, refuse, switch off, log, delete.
    const standup = await channel("standup", ["planner"]);
    await page.locator('[data-agent-row="planner"] button').click();
    const profile = page.locator('[data-agent-page="planner"]');
    check("the sidebar's Agents section opens Planner's profile on its Heartbeat tab", (await visible(profile)) && (await visible(profile.getByRole("tab", { name: /Heartbeat/ }))));
    check("with no triggers the tab says so in the expected words", await visible(profile.getByText("No heartbeat yet")));
    await shot("u17-profile-empty.png");

    await profile.getByRole("button", { name: "New heartbeat" }).click();
    const sheet = page.locator("[data-new-heartbeat]");
    check("New heartbeat opens the sheet with the starter check", (await visible(sheet)) && /ctx\.unanswered\(30\)/.test(await sheet.locator("#heartbeat-code").inputValue()));
    await sheet.locator("#heartbeat-name").fill("Standup watch");
    check("the sheet shows where the check will live", await visible(sheet.getByText("triggers/standup-watch/check.js")));
    await sheet.locator("#heartbeat-what").fill("Posts in #standup");
    const schedule = sheet.getByRole("button", { name: "How often" });
    check("the schedule starts at every 15 minutes", /Every 15 minutes/.test(await textOf(schedule)), await textOf(schedule));
    await schedule.click();
    await page.getByRole("menuitem", { name: "Only on new messages" }).click();
    await sheet.locator("#heartbeat-code").fill(wakeOn("#u17-standup", "standup-ok"));
    await shot("u17-new-heartbeat.png");
    await sheet.getByRole("button", { name: "Create heartbeat" }).click();
    const row = profile.locator('[data-trigger-row="standup-watch"]');
    check("the new heartbeat is listed with its summary", (await visible(row)) && /on new messages · Posts in #standup/.test(await textOf(row)), await textOf(row));
    check(
      "the sheet wrote both files",
      /^---\non: \[message\]\nmax_wakes_per_hour: 6\nenabled: true\ndescription: "Posts in #standup"\n---/.test(fileOf("planner", "standup-watch", "TRIGGER.md") ?? "") && /#u17-standup/.test(fileOf("planner", "standup-watch", "check.js") ?? ""),
      fileOf("planner", "standup-watch", "TRIGGER.md"),
    );

    await runnerReads();
    const first = await post(standup, "#u17-standup first notes");
    check("the runner wakes Planner through the trigger made in the tab", (await until(() => wakesOf(first.id), (d) => d.length === 1)).length === 1);
    check("the row shows the wake and the hour's budget", (await visible(row.locator('[data-trigger-last="wake"]'), 10_000)) && /1 of 6 wakes this hour/.test(await textOf(row)), await textOf(row));
    check("recent decisions list the wake", await visible(profile.locator('[data-decision="wake"]')));
    await shot("u17-heartbeat-woke.png");

    await row.getByRole("button", { name: /standup-watch/ }).first().click();
    const editor = profile.locator('[data-heartbeat-editor="standup-watch"]');
    const source = editor.locator("textarea");
    check("opening the row shows TRIGGER.md in the editor", (await visible(source)) && /description: "Posts in #standup"/.test(await source.inputValue()));
    await source.fill(meta(["on: [message]", "every: 10s", 'description: "Posts in #standup"']));
    check(
      "a TRIGGER.md the runner would refuse is not saved, and the editor says why",
      await refusedOnPurpose(async () => {
        await editor.getByRole("button", { name: "Save" }).click();
        return (await visible(editor.getByRole("alert").filter({ hasText: "every is 10s; the shortest is 60s" }))) && !/10s/.test(fileOf("planner", "standup-watch", "TRIGGER.md") ?? "");
      }),
    );
    await shot("u17-editor-refused.png");
    await source.fill(meta(["on: [message]", "max_wakes_per_hour: 2", 'description: "Posts in #standup"']));
    await editor.getByRole("button", { name: "Save" }).click();
    check("a valid edit lands in TRIGGER.md", await until(() => /max_wakes_per_hour: 2/.test(fileOf("planner", "standup-watch", "TRIGGER.md") ?? ""), (v) => v));
    await editor.getByRole("button", { name: "check.js" }).click();
    await source.fill(wakeOn("#u17-standup-2", "standup-two"));
    await source.press(process.platform === "darwin" ? "Meta+s" : "Control+s");
    check("check.js saves with the keyboard shortcut", await until(() => /#u17-standup-2/.test(fileOf("planner", "standup-watch", "check.js") ?? ""), (v) => v));
    await editor.getByRole("button", { name: "Back to the heartbeat list" }).click();
    const second = await post(standup, "#u17-standup-2 more notes");
    check("the runner picks the edits up: the new check wakes Planner", (await until(() => wakesOf(second.id), (d) => d.length === 1)).length === 1);
    check("the row counts against the edited budget", await until(async () => /2 of 2 wakes this hour/.test(await textOf(row)), (v) => v, 10_000), await textOf(row));

    mkdirSync(folder("planner", "broken"), { recursive: true });
    writeFileSync(join(folder("planner", "broken"), "TRIGGER.md"), meta(["on: [tick]", "description: Broken on purpose"]));
    writeFileSync(join(folder("planner", "broken"), "check.js"), wakeOn("#never", "never"));
    const broken = profile.locator('[data-trigger-row="broken"]');
    check(
      "a bad file written outside the tab is listed as not running, with the reason",
      (await visible(broken.locator("text=Not running: on: tick needs every, to say how often"), 10_000)) && (await broken.getAttribute("data-trigger-state")) === "refused",
      await textOf(broken),
    );
    check("recent decisions show the refusal", await visible(profile.locator('[data-decision="invalid"]'), 10_000));
    await shot("u17-heartbeat-refused.png");

    await row.getByRole("switch", { name: "standup-watch runs" }).click();
    check("the switch turns the trigger off in TRIGGER.md", (await until(() => /enabled: false/.test(fileOf("planner", "standup-watch", "TRIGGER.md") ?? ""), (v) => v)) && (await until(async () => row.getAttribute("data-trigger-state"), (v) => v === "off")) === "off");
    check("the row reads Off", /Off · on new messages/.test(await textOf(row)), await textOf(row));
    const logged = logOf("standup-watch").length;
    const third = await post(standup, "#u17-standup-2 while it is off");
    await sleep(2500);
    check("a trigger switched off in the tab wakes no one", (await wakesOf(third.id)).length === 0 && logOf("standup-watch").length === logged);

    await broken.getByRole("button", { name: /broken/ }).first().click();
    await profile.locator('[data-heartbeat-editor="broken"]').getByRole("button", { name: "Delete heartbeat" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    const backToList = (await gone(profile.locator('[data-heartbeat-editor="broken"]'))) && (await visible(row));
    check("Delete removes the heartbeat's folder, and the list comes back without it", backToList && !existsSync(folder("planner", "broken")) && (await broken.count()) === 0);
    await shot("u17-heartbeat-list.png");

    // 4. The run tab's composer: steer Critic while it works, follow up once it has finished, and Scout stays read-only.
    const idle = (chatId: string) => until(async () => (await http<{ chat: ChatSession & { running?: boolean } }>("GET", url(`/api/chats/${chatId}`))).body.chat.running, (r) => !r);
    const chatsBefore = new Set((await http<{ chats: { id: string }[] }>("GET", url(`/api/workspaces/${ws.id}/chats`))).body.chats.map((c) => c.id));
    await page.getByRole("button", { name: "New chat" }).first().click();
    const uiChat = (await until(async () => (await http<{ chats: { id: string }[] }>("GET", url(`/api/workspaces/${ws.id}/chats`))).body.chats.find((c) => !chatsBefore.has(c.id)), (c) => Boolean(c)))!.id;
    const composer = page.locator("textarea").first();
    await composer.fill("#u17-bg-critic 8");
    await composer.press("Enter");
    const dispatch = page.locator("[data-dispatch]").last();
    await visible(dispatch.getByText("Asking Critic"));
    await dispatch.locator("button").first().click();
    await dispatch.locator('[data-run-row="critic"]').getByRole("button", { name: "Chat" }).click();
    const runPage = page.locator("[data-run-page]");
    const steerBox = runPage.locator('[data-run-composer="steer"] textarea');
    check("a working specialist's run tab has a composer that steers it", (await visible(steerBox)) && (await steerBox.getAttribute("placeholder")) === "Steer Critic…" && (await runPage.getByText("Read-only").count()) === 0);
    await steerBox.fill("#u17-heard UI-STEER-17");
    await steerBox.press("Enter");
    check("the steer shows as Steering until Critic takes it", await visible(runPage.locator('[data-run-send="queued"]', { hasText: "Steering" })));
    await shot("u17-run-steering.png");
    check("once Critic takes it, the row reads Steered and the message is in the transcript", (await visible(runPage.locator('[data-run-send="delivered"]', { hasText: "Steered" }), 30_000)) && (await visible(runPage.getByText("#u17-heard UI-STEER-17"))));
    check("Critic's report answers the steer, and the fake model saw it", (await visible(runPage.getByText("heard UI-STEER-17"), 30_000)) && sawUserText("#u17-heard UI-STEER-17"));
    await visible(runPage.locator('[data-run-status="completed"]'), 20_000);
    await shot("u17-run-steered.png");

    const followBox = runPage.locator('[data-run-composer="follow-up"] textarea');
    check("after Critic finished, its tab offers a follow-up, since it keeps a session for the chat", (await visible(followBox, 20_000)) && (await followBox.getAttribute("placeholder")) === "Brief Critic again…");
    await followBox.fill("#u17-heard UI-FOLLOW-17");
    await followBox.press("Enter");
    check("the follow-up is delivered and answered in the same tab", (await visible(runPage.locator('[data-run-send="delivered"]', { hasText: "Delivered" }), 20_000)) && (await visible(runPage.getByText("heard UI-FOLLOW-17"), 30_000)));
    check("the fake model saw the follow-up as a new run in Critic's session", sawUserText("#u17-heard UI-FOLLOW-17") && (await runsOf(uiChat)).filter((r) => r.agentId === "critic").length === 2);
    await visible(runPage.locator('[data-run-status="completed"]'), 20_000);
    await shot("u17-run-follow-up.png");

    await idle(uiChat);
    await page.locator(`[data-work-area] [title="${(await http<{ chat: ChatSession }>("GET", url(`/api/chats/${uiChat}`))).body.chat.title}"]`).first().click();
    await composer.fill("#u17-bg-scout");
    await composer.press("Enter");
    const scoutRow = page.locator("[data-dispatch]").last();
    await visible(scoutRow.getByText("Asked Scout"), 20_000);
    await scoutRow.locator("button").first().click();
    await scoutRow.locator('[data-run-row="scout"]').getByRole("button", { name: "Chat" }).click();
    check(
      "a finished one-off specialist's tab is read-only and says why",
      (await visible(runPage.locator("[data-run-readonly]", { hasText: "This was a one-off job, and Scout's session ended with it. Ask Kestrel to dispatch Scout again." }))) &&
        (await visible(runPage.getByText("Read-only"))) &&
        (await runPage.locator("[data-run-composer]").count()) === 0,
    );
    await shot("u17-run-readonly.png");

    check("no console errors", errors.length === 0, errors);
    console.log(`screenshots: ${SHOTS}`);
  } finally {
    await browser.close();
  }
}

await finish();
