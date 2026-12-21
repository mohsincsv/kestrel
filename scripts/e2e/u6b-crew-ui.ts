// U6b: the crew in the chat UI, in a real (headless) Chromium against kestrel-api serving the production build. The lead
// is driven through the fake model: a wait dispatch, a background dispatch whose sub-rows move from Working to Finished,
// Chat opening a specialist's live transcript, the task banner and Open task, python rows (output, live output, readable
// failures) and channel tool rows. The bridge half (tool_progress, a wait's run ids, the run stream) is checked over HTTP
// first, so it is covered even without a browser.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Channel, ChatSession, ChatSummary, ConversationMessage, CrewRun, Delivery, StreamEvent, Workspace } from "../../shared/types.js";
import { check, finish, http, makeWorkspace, openStream, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U6B_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u6b-screens");

// playwright is not a dependency (the owner's machine has it globally), so its API is untyped here.
type Pw = any;

async function loadPlaywright(): Promise<{ chromium: Pw; executablePath?: string } | string> {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    "playwright-core",
    "playwright",
    "/opt/homebrew/lib/node_modules/playwright/node_modules/playwright-core/index.mjs",
    "/usr/local/lib/node_modules/playwright/node_modules/playwright-core/index.mjs",
  ].filter((c): c is string => Boolean(c));
  let pw: Pw = null;
  for (const spec of candidates) {
    pw = await import(spec).catch(() => null);
    if (pw?.chromium) break;
  }
  if (!pw?.chromium) return "playwright-core not found (set PLAYWRIGHT_CORE to its index.mjs)";
  if (process.env.CHROMIUM_PATH) return { chromium: pw.chromium, executablePath: process.env.CHROMIUM_PATH };
  const cache = join(homedir(), "Library", "Caches", "ms-playwright");
  const shells = existsSync(cache) ? readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse() : [];
  for (const dir of shells) {
    for (const sub of ["chrome-headless-shell-mac-arm64", "chrome-headless-shell-mac-x64", "chrome-headless-shell-linux64"]) {
      const exe = join(cache, dir, sub, "chrome-headless-shell");
      if (existsSync(exe)) return { chromium: pw.chromium, executablePath: exe };
    }
  }
  return { chromium: pw.chromium };
}

const playwright = await loadPlaywright();
if (typeof playwright !== "string" && process.env.U6B_SKIP_BUILD !== "1") {
  const build = spawnSync(join(ROOT, "node_modules", ".bin", "vite"), ["build", "--logLevel", "error"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error("vite build failed");
}

Object.assign(process.env, { KESTREL_DISPATCH_INTERVAL_MS: "100", KESTREL_DISPATCH_CONCURRENCY: "6" });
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

const ws = (await http<{ workspace: Workspace }>("POST", url("/api/workspaces"), { path: makeWorkspace({ "notes.txt": "beta\nalpha\n" }) })).body.workspace;
check("a workspace is created for the check", Boolean(ws?.id), ws);
const getChat = async (id: string) => (await http<{ chat: ChatSession & { running: boolean } }>("GET", url(`/api/chats/${id}`))).body.chat;
const runsOf = async (id: string) => (await http<{ runs: CrewRun[] }>("GET", url(`/api/runs?parentId=${id}`))).body.runs;
/** Idle for a second in a row, so steers still in flight have landed. */
async function idle(chatId: string, timeoutMs = 30_000): Promise<void> {
  let quiet = 0;
  await until(async () => ((await getChat(chatId)).running ? (quiet = 0) : ++quiet), (n) => n >= 7, timeoutMs);
}

// The bridge half over HTTP.
{
  const chat = (await http<{ chat: ChatSession }>("POST", url(`/api/workspaces/${ws.id}/chats`), {})).body.chat.id;
  const tap = await openStream(url(`/api/chats/${chat}/stream`));
  await http("POST", url(`/api/chats/${chat}/messages`), { prompt: "#py import time; [print(f'tick {i}', flush=True) or time.sleep(0.4) for i in range(4)]" });
  const first = (await tap.next((e) => e.type === "tool_progress", 30_000)) as Extract<StreamEvent, { type: "tool_progress" }>;
  const result = await tap.next((e) => e.type === "tool_result", 30_000);
  check("a python cell streams tool_progress with its output so far, before its result", /^status: running\ntick 0/.test(first.output) && tap.events.indexOf(first) < tap.events.indexOf(result), first);
  await tap.next((e) => e.type === "run_end", 30_000);
  const block = (await getChat(chat)).messages.flatMap((m) => m.tools ?? []).find((t) => t.name === "python");
  check("the stored python call keeps its result and no leftover progress", block?.progress === undefined && /tick 3/.test(block?.result ?? ""), block);

  await http("POST", url(`/api/chats/${chat}/messages`), { prompt: "#u6b-wait" });
  const call = (await tap.next((e) => e.type === "tool_use_complete" && e.name === "agents", 30_000)) as Extract<StreamEvent, { type: "tool_use_complete" }>;
  const linked = await until(async () => (await runsOf(chat)).filter((r) => r.toolCallId === call.id), (rs) => rs.length === 1);
  const answered = tap.events.some((e) => e.type === "tool_result" && e.id === call.id);
  check(
    "a wait dispatch's run record carries its tool call id and job index while the call still runs",
    linked.length === 1 && linked[0].kind === "specialist" && linked[0].job === 0 && linked[0].agentId === "critic" && !answered,
    { linked, answered },
  );
  const runTap = await openStream(url(`/api/runs/${linked[0].sessionId}/stream`));
  const seen = await runTap.next((e) => e.type === "text_delta" || e.type === "snapshot" || e.type === "run_end", 20_000).then(() => true, () => false);
  check("GET /api/runs/:sessionId/stream carries the specialist session's events", seen, runTap.events.map((e) => e.type));
  await tap.next((e) => e.type === "run_end", 30_000);
  runTap.close();

  await idle(chat);
  await http("POST", url(`/api/chats/${chat}/messages`), { prompt: "#u6b-wait-long" });
  const longCall = (await tap.next((e) => e.type === "tool_use_complete" && e.name === "agents", 30_000)) as Extract<StreamEvent, { type: "tool_use_complete" }>;
  const cut = (await tap.next((e) => e.type === "tool_result" && e.id === longCall.id, 30_000)) as Extract<StreamEvent, { type: "tool_result" }>;
  const longRuns = (await runsOf(chat)).filter((r) => r.toolCallId === longCall.id);
  check("a full-delivery result over 8 KB is cut to a preview, and its run is still found by the call id", /\[Saved as outputs\["out_/.test(cut.output) && longRuns.length === 1 && longRuns[0].status === "completed", { head: cut.output.slice(-160), longRuns });
  await tap.next((e) => e.type === "run_end", 30_000);
  tap.close();
}

if (typeof playwright === "string") {
  console.log(`SKIP browser part: ${playwright}. Only the bridge half was checked.`);
} else {
  mkdirSync(SHOTS, { recursive: true });
  const browser = await playwright.chromium.launch({ executablePath: playwright.executablePath });
  try {
    const page: Pw = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    const errors: string[] = [];
    page.on("console", (m: Pw) => m.type() === "error" && errors.push(m.text()));
    page.on("pageerror", (e: Error) => errors.push(e.message));
    const visible = async (locator: Pw, timeout = 20_000) => locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
    const textOf = async (locator: Pw) => ((await locator.count()) ? ((await locator.first().innerText()) as string) : "");
    const shot = (name: string) => page.screenshot({ path: join(SHOTS, name) });
    const known = new Set<string>();
    const chatTab = (title: string) => page.locator(`[data-work-area] [title="${title}"]`);

    /** Opens a new chat from the tab bar and returns its id. */
    async function newChat(): Promise<string> {
      for (const c of (await http<{ chats: ChatSummary[] }>("GET", url(`/api/workspaces/${ws.id}/chats`))).body.chats) known.add(c.id);
      await page.getByRole("button", { name: "New chat" }).first().click();
      const chats = await until(async () => (await http<{ chats: ChatSummary[] }>("GET", url(`/api/workspaces/${ws.id}/chats`))).body.chats, (cs) => cs.some((c) => !known.has(c.id)));
      const id = chats.find((c) => !known.has(c.id))!.id;
      known.add(id);
      await page.locator("textarea").first().waitFor({ state: "visible" });
      return id;
    }

    /** Types a prompt into the composer of the open chat and waits until that turn has started. */
    async function say(chatId: string, prompt: string): Promise<void> {
      await idle(chatId);
      const before = (await getChat(chatId)).messages.length;
      const box = page.locator("textarea").first();
      await box.fill(prompt);
      await box.press("Enter");
      await until(async () => (await getChat(chatId)).messages.length, (n) => n > before);
    }

    await page.goto(`${stack.api}/`);

    // 1. A wait dispatch: the row and waiting row while Critic works, then its result.
    const chatA = await newChat();
    await say(chatA, "#u6b-wait");
    const waitRow = page.locator("[data-dispatch]").last();
    check("a wait dispatch shows a live row: Asking Critic", (await visible(waitRow.getByText("Asking Critic"))) && (await visible(waitRow.locator('[role="img"][aria-label="Critic"]'))));
    check("while the lead waits, the waiting row names Critic", await visible(page.locator("[data-waiting-row]", { hasText: "Waiting on Critic" })));
    await shot("u6b-wait-running.png");
    await idle(chatA);
    check("once Critic is done the row reads Asked Critic and the waiting row is gone", (await visible(waitRow.getByText("Asked Critic"))) && (await page.locator("[data-waiting-row]").count()) === 0);
    await waitRow.locator("button").first().click();
    const critic = waitRow.locator('[data-run-row="critic"]');
    check(
      "the sub-row shows Critic, the task, Finished with its elapsed time, and Chat",
      (await visible(critic.locator('[data-run-status="completed"]'))) &&
        /Critic[\s\S]*Review the pilot plan[\s\S]*Finished\s*· \d+s[\s\S]*Chat/.test(await textOf(critic)),
      await textOf(critic),
    );
    await critic.locator("button[aria-expanded]").click();
    check("opening the sub-row shows Critic's result", await visible(critic.locator("[data-run-output]", { hasText: "CRITIC-SAYS-42" })));
    await shot("u6b-wait-done.png");

    // 2. A background dispatch: sub-rows tick while working, move to Finished, and Chat opens a live transcript.
    await say(chatA, "#u6b-bg");
    const bgRow = page.locator("[data-dispatch]").last();
    check("a background dispatch reads Asking 2 agents with both avatars", (await visible(bgRow.getByText("Asking 2 agents"))) && (await bgRow.locator('[role="img"]').count()) === 2);
    await bgRow.locator("button").first().click();
    const analyst = bgRow.locator('[data-run-row="analyst"]');
    check("the background sub-rows show Working after the tool call returned", (await visible(analyst.locator('[data-run-status="running"]'))) && (await getChat(chatA)).messages.some((m) => m.tools?.some((t) => t.name === "agents" && t.status === "done" && /"background"/.test(t.result ?? ""))));
    check("the row counts replies while they work", /0 of 2 replied|1 of 2 replied/.test(await textOf(bgRow.locator("button").first())), await textOf(bgRow.locator("button").first()));
    const t1 = await textOf(analyst.locator("[data-elapsed]"));
    await sleep(2200);
    const t2 = await textOf(analyst.locator("[data-elapsed]"));
    check("the elapsed timer ticks while the specialist works", /^· \d+s$/.test(t1) && /^· \d+s$/.test(t2) && t1 !== t2, { t1, t2 });
    await shot("u6b-bg-working.png");

    await analyst.getByRole("button", { name: "Chat" }).click();
    const runPage = page.locator("[data-run-page]");
    check("Chat opens Analyst's session as a work-area tab", (await visible(runPage)) && (await visible(chatTab("Analyst"))));
    check("the transcript shows the brief and Analyst working", (await visible(runPage.getByText("Check the noise floor."))) && (await visible(runPage.locator('[data-run-status="running"]'))));
    check("the reply streams into the open transcript and the header moves to Finished", (await visible(runPage.getByText(/ANALYST-SAYS-9/), 30_000)) && (await visible(runPage.locator('[data-run-status="completed"]'))));
    await shot("u6b-run-view.png");

    await chatTab((await getChat(chatA)).title).click();
    const bgAgain = page.locator("[data-dispatch]").filter({ hasText: "2 agents" }).last();
    await visible(bgAgain);
    check("back in the chat, the dispatch reads Asked 2 agents and all replied", (await visible(bgAgain.getByText("Asked 2 agents"))) && (await visible(bgAgain.getByText("all replied"))), await textOf(bgAgain));
    await bgAgain.locator("button").first().click();
    check(
      "both sub-rows moved to Finished",
      (await visible(bgAgain.locator('[data-run-row="scout"] [data-run-status="completed"]'))) && (await visible(bgAgain.locator('[data-run-row="analyst"] [data-run-status="completed"]'))),
    );
    await shot("u6b-bg-done.png");
    await bgAgain.locator('[data-run-row="scout"]').getByRole("button", { name: "Chat" }).click();
    check("Chat on Scout opens Scout's transcript with its reply", (await visible(chatTab("Scout"))) && (await visible(page.locator("[data-run-page]").getByText(/SCOUT-FOUND-7/))));

    // 3. A wait whose result the output store cut to a preview still shows its run, then a task: the banner, Completed, Open task.
    const chatB = await newChat();
    await say(chatB, "#u6b-wait-long");
    await idle(chatB);
    const longRow = page.locator("[data-dispatch]").last();
    check("a dispatch whose result was cut to a preview still reads Asked Engineer", await visible(longRow.getByText("Asked Engineer")));
    await longRow.locator("button").first().click();
    check("and its sub-row shows Engineer Finished", await visible(longRow.locator('[data-run-row="engineer"] [data-run-status="completed"]')));
    await say(chatB, "#u6b-task");
    const banner = page.locator("[data-task-banner]");
    check("the task banner appears above the messages with the task and Running", (await visible(banner.getByText("sort-notes"))) && (await visible(banner.locator('[data-task-status="running"]', { hasText: "Running" }))));
    const taskRow = page.locator('[data-task-call="create_task"]').last();
    check("the tasks call reads Started a task, sort-notes, Working", /Started a task[\s\S]*sort-notes[\s\S]*Working/.test(await textOf(taskRow)), await textOf(taskRow));
    await shot("u6b-task-running.png");
    check("the banner moves to Completed when the task ends", await visible(banner.locator('[data-task-status="completed"]', { hasText: "Completed" }), 30_000));
    await banner.getByRole("button", { name: "Open task" }).click();
    check(
      "Open task opens the task's session with its report",
      (await visible(chatTab("Engineer: sort-notes"))) && (await visible(page.locator("[data-run-page]").getByText("Task sort-notes"))) && (await visible(page.locator("[data-run-page]").getByText(/TASK-OK-5/))),
    );
    await shot("u6b-task-view.png");

    // 4. Python: Ran code, the code and output, live output while running, and failures in words.
    const chatC = await newChat();
    await say(chatC, "#py print('hello from the kernel')");
    await idle(chatC);
    const okRow = page.locator("button", { hasText: "Ran code" }).last();
    check("a python call reads Ran code", await visible(okRow));
    await okRow.click();
    check(
      "opening it shows the code and the output, without the status line",
      (await visible(page.locator("[data-python-code]", { hasText: "print('hello from the kernel')" }))) &&
        (await textOf(page.locator("[data-python-output]").last())).trim() === "hello from the kernel",
      await textOf(page.locator("[data-python-output]").last()),
    );
    await say(chatC, "#py import time; [print(f'tick {i}', flush=True) or time.sleep(0.7) for i in range(5)]");
    const live = page.locator("[data-live-output]");
    check("a running cell shows its output live under Running code", (await visible(live.getByText("tick 0"))) && (await visible(page.locator("button", { hasText: "Running code" }))));
    await shot("u6b-python-live.png");
    await idle(chatC);
    check("the live output gives way to the finished row", (await live.count()) === 0 && (await visible(page.locator("button", { hasText: "Ran code" }).last())));
    await say(chatC, "#py 1/0");
    await idle(chatC);
    const errRow = page.locator("button", { hasText: "Ran code" }).filter({ hasText: "ZeroDivisionError: division by zero" }).last();
    check("an exception reads Ran code with the exception, not Tried running code", (await visible(errRow)) && (await page.getByText("Tried running code").count()) === 0);
    await errRow.click();
    check("opening it says what happened in place of the generic failure copy", (await visible(page.locator("[data-python-failure]", { hasText: "ZeroDivisionError: division by zero." }))) && (await page.getByText("This step didn’t go through").count()) === 0);
    await say(chatC, "#py timeout=1 import time; time.sleep(5)");
    await idle(chatC);
    const slowRow = page.locator("button", { hasText: "timed out after 1 s" }).last();
    check("a timeout reads timed out after 1 s", await visible(slowRow));
    await slowRow.click();
    check("and says the variables are kept", await visible(page.locator("[data-python-failure]", { hasText: "Timed out after 1 s. Variables set before the stop are kept." })));
    await shot("u6b-python.png");

    // 5. Channel tool rows: posted, replied, filed, and a listen session that stayed quiet.
    const chatD = await newChat();
    await say(chatD, '#u4b-call channels {"action":"post","channel":"general","body":"Pilot is green."}');
    await idle(chatD);
    check("a channels post reads Posted in #general with the message", await visible(page.locator("button", { hasText: "Posted in #general" }).filter({ hasText: "Pilot is green." })));
    const general = (await http<{ channels: Channel[] }>("GET", url(`/api/workspaces/${ws.id}/channels`))).body.channels.find((c) => c.isGeneral)!;
    const posted = (await http<{ messages: ConversationMessage[] }>("GET", url(`/api/channels/${general.id}/messages`))).body.messages.find((m) => m.body === "Pilot is green.")!;
    await say(chatD, `#u4b-call channels {"action":"reply","message_id":"${posted.id}","body":"Numbers next."}`);
    await idle(chatD);
    check("a channels reply reads Replied in #general", await visible(page.locator("button", { hasText: "Replied in #general" }).filter({ hasText: "Numbers next." })));
    await say(chatD, '#u4b-call issues {"action":"create","title":"Fix the loader"}');
    await idle(chatD);
    check("an issues create reads Filed KES-1 with the title", await visible(page.locator("button", { hasText: "Filed KES-1" }).filter({ hasText: "Fix the loader" })));
    check("channel and issue rows stay one line (no chevron to open)", (await page.locator("button", { hasText: "Filed KES-1" }).last().isDisabled()) === true);
    await shot("u6b-channel-rows.png");

    const triage = (await http<{ message: ConversationMessage }>("POST", url(`/api/channels/${general.id}/messages`), { body: "Who can take the loader? #u4b-triage" })).body.message;
    const deliveries = await until(
      async () => (await http<{ deliveries: Delivery[] }>("GET", url(`/api/messages/${triage.id}/deliveries`))).body.deliveries,
      (ds) => ds.some((d) => d.agentId === "analyst" && d.kind === "listen" && d.status === "completed"),
      30_000,
    );
    const quiet = deliveries.find((d) => d.agentId === "analyst" && d.kind === "listen")!;
    await page.evaluate(([wsId, key]: [string, string]) => {
      const tabs = JSON.parse(localStorage.getItem("kestrel:tabs") ?? "{}") as Record<string, string[]>;
      tabs[wsId] = [...(tabs[wsId] ?? []), key];
      localStorage.setItem("kestrel:tabs", JSON.stringify(tabs));
    }, [ws.id, `run:${quiet.sessionId}`]);
    await page.reload();
    check("restored run tabs name themselves after a reload", (await visible(chatTab("Analyst"))) && (await visible(chatTab("Engineer: sort-notes"))) && (await page.locator('[data-work-area] [title="Crew run"]').count()) === 0);
    await chatTab("Analyst: triage").click();
    check("a listen session's respond reads Stayed quiet with its reason", await visible(page.locator("[data-run-page]").locator("button", { hasText: "Stayed quiet" }).filter({ hasText: "Not my area" })));
    await shot("u6b-respond.png");

    check("no console errors", errors.length === 0, errors);
    console.log(`screenshots: ${SHOTS}`);
  } finally {
    await browser.close();
  }
}

await finish();
