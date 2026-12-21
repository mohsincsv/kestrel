// U15: the swarm monitor and the swarm graph. The bridge half checks GET /api/swarm/monitor over HTTP: a chat thread moving through working, waiting,
// done, failed and stopped, a channel conversation labelled with its channel, and crew and listen sessions left out. The
// browser half drives headless Chromium (software WebGL) against kestrel-api serving the production build: the swarm graph
// toggle opens the swarm graph on a canvas, a specialist starting and finishing shows on it, crew sounds stay silent while
// off and play once on, the stage stops drawing while the page is hidden, the Swarm control chip lists the chat's task, and the
// /#swarm-monitor panel lists the chat and opens it in the main window.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SwarmMonitorView } from "../../shared/swarm-monitor.js";
import type { Channel, ChatSession, ChatSummary, ConversationMessage, CrewRun, Delivery, Workspace } from "../../shared/types.js";
import { check, finish, http, loadPlaywright, makeWorkspace, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U15_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u15-screens");

const playwright = process.env.U15_SKIP_BROWSER === "1" ? "skipped by U15_SKIP_BROWSER=1" : await loadPlaywright();
if (typeof playwright !== "string" && process.env.U15_SKIP_BUILD !== "1") {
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
const newChatApi = async () => (await http<{ chat: ChatSession }>("POST", url(`/api/workspaces/${ws.id}/chats`), {})).body.chat.id;
const prompt = (chatId: string, text: string) => http("POST", url(`/api/chats/${chatId}/messages`), { prompt: text });
const monitor = async () => (await http<SwarmMonitorView>("GET", url("/api/swarm/monitor"))).body;
const threads = async () => (await monitor()).workspaces.flatMap((w) => w.threads);
const threadOf = async (sessionId: string) => (await threads()).find((t) => t.sessionId === sessionId);
async function idle(chatId: string, timeoutMs = 30_000): Promise<void> {
  let quiet = 0;
  await until(async () => ((await getChat(chatId)).running ? (quiet = 0) : ++quiet), (n) => n >= 7, timeoutMs);
}

{
  check("the panel starts empty", (await monitor()).workspaces.length === 0, await monitor());

  const chat = await newChatApi();
  await prompt(chat, "#u3-hold keep going");
  const working = await until(() => threadOf(chat), (t) => t?.state === "working" && t.activity !== null);
  check(
    "a running chat is a working thread with what it is doing, in its workspace",
    working?.kind === "chat" && working.title === (await getChat(chat)).title && working.agentName === "Kestrel" && (await monitor()).workspaces[0]?.name === ws.name,
    { working, view: await monitor() },
  );
  await http("POST", url(`/api/chats/${chat}/abort`));
  const stopped = await until(() => threadOf(chat), (t) => t?.state === "stopped");
  check("a stopped run reads stopped, with no activity", stopped?.state === "stopped" && stopped.activity === null, stopped);

  await idle(chat);
  await prompt(chat, "#ask which data?");
  const waiting = await until(() => threadOf(chat), (t) => t?.state === "waiting");
  check("a pending question is a waiting thread (needs you)", waiting?.state === "waiting", waiting);
  const pending = (await getChat(chat)).pendingQuestion as { toolCallId?: string } | null;
  await http("POST", url(`/api/chats/${chat}/answer`), { toolCallId: pending?.toolCallId, answers: ["2024", ["bar"], "no"] });
  const answered = await until(() => threadOf(chat), (t) => t?.state === "done");
  check("answering moves it on and the settled run reads done", answered?.state === "done" && (answered.since ?? 0) >= (waiting?.since ?? 0), answered);

  const broken = await newChatApi();
  await prompt(broken, "#no-room please");
  const failed = await until(() => threadOf(broken), (t) => t?.state === "failed");
  check("a run that ends in an error is a failed thread", failed?.state === "failed", failed);
  check("threads that need the owner sort first: failed before done", (await threads()).findIndex((t) => t.sessionId === broken) < (await threads()).findIndex((t) => t.sessionId === chat), await threads());

  await prompt(chat, "#u6b-bg");
  const runs = await until(
    async () => (await http<{ runs: CrewRun[] }>("GET", url(`/api/runs?parentId=${chat}`))).body.runs,
    (rs) => rs.length === 2 && rs.every((r) => r.status === "completed"),
    40_000,
  );
  check("specialist sessions stay off the panel; the chat that sent them is on it", runs.length === 2 && !(await threads()).some((t) => runs.some((r) => r.sessionId === t.sessionId)), await threads());

  const general = (await http<{ channels: Channel[] }>("GET", url(`/api/workspaces/${ws.id}/channels`))).body.channels.find((c) => c.isGeneral)!;
  const triage = (await http<{ message: ConversationMessage }>("POST", url(`/api/channels/${general.id}/messages`), { body: "Who takes the loader? #u4b-triage" })).body.message;
  const deliveries = await until(
    async () => (await http<{ deliveries: Delivery[] }>("GET", url(`/api/messages/${triage.id}/deliveries`))).body.deliveries,
    (ds) => ds.some((d) => d.kind === "reply" && d.status === "completed") && ds.filter((d) => d.kind === "listen").every((d) => d.status === "completed"),
    40_000,
  );
  const reply = deliveries.find((d) => d.kind === "reply")!;
  const conv = await until(() => threadOf(reply.sessionId), (t) => t?.state === "done");
  check(
    "a channel conversation is a thread named for its channel, by the agent who answered",
    conv?.kind === "conversation" && conv.title === "#general" && conv.agentId === reply.agentId && conv.agentName === "Engineer",
    conv,
  );
  check("listen sessions stay off the panel", !(await threads()).some((t) => t.sessionId.startsWith("listen-")), (await threads()).map((t) => t.sessionId));
}

if (typeof playwright === "string") {
  console.log(`SKIP browser part: ${playwright}. Only the bridge half was checked.`);
} else {
  mkdirSync(SHOTS, { recursive: true });
  type Pw = any;
  const browser = await playwright.chromium.launch({
    executablePath: playwright.executablePath,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--autoplay-policy=no-user-gesture-required"],
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    // A string, not a function: tsx would wrap a function's inner closures in a helper the page does not have.
    await context.addInitScript(`
      const probe = { contexts: 0, tones: 0, draws: 0 };
      window.__probe = probe;
      const Native = window.AudioContext;
      if (Native) {
        window.AudioContext = class extends Native { constructor(o) { super(o); probe.contexts++; } };
        const start = OscillatorNode.prototype.start;
        OscillatorNode.prototype.start = function (when) { probe.tones++; return start.call(this, when); };
      }
      for (const proto of [WebGLRenderingContext.prototype, WebGL2RenderingContext.prototype]) {
        for (const name of ["drawElements", "drawArrays", "drawElementsInstanced", "drawArraysInstanced"]) {
          const native = proto[name];
          if (native) proto[name] = function (...args) { probe.draws++; return native.apply(this, args); };
        }
      }
      window.__setHidden = (hidden) => {
        Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
        document.dispatchEvent(new Event("visibilitychange"));
      };
    `);
    const page: Pw = await context.newPage();
    const errors: string[] = [];
    const watch = (p: Pw, who: string) => {
      p.on("console", (m: Pw) => m.type() === "error" && errors.push(`${who}: ${m.text()}`));
      p.on("pageerror", (e: Error) => errors.push(`${who}: ${e.message}`));
    };
    watch(page, "main");
    const visible = async (locator: Pw, timeout = 20_000) => locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
    const textOf = async (locator: Pw) => ((await locator.count()) ? ((await locator.first().innerText()) as string) : "");
    const shot = (p: Pw, name: string) => p.screenshot({ path: join(SHOTS, name) });
    const probe = async () => (await page.evaluate(() => ({ ...(window as any).__probe }))) as { contexts: number; tones: number; draws: number };
    const known = new Set<string>();

    async function newChat(): Promise<string> {
      for (const c of (await http<{ chats: ChatSummary[] }>("GET", url(`/api/workspaces/${ws.id}/chats`))).body.chats) known.add(c.id);
      await page.getByRole("button", { name: "New chat" }).first().click();
      const chats = await until(async () => (await http<{ chats: ChatSummary[] }>("GET", url(`/api/workspaces/${ws.id}/chats`))).body.chats, (cs) => cs.some((c) => !known.has(c.id)));
      const id = chats.find((c) => !known.has(c.id))!.id;
      known.add(id);
      await page.locator("textarea").first().waitFor({ state: "visible" });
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

    await page.goto(`${stack.api}/`);

    await page.getByRole("button", { name: "Settings" }).first().click();
    await page.getByRole("navigation", { name: "Settings sections" }).getByText("Notifications").click();
    const monitorSwitch = page.locator("#swarm-monitor-float");
    const soundSwitch = page.locator("#crew-sounds");
    check(
      "Settings → Notifications has Swarm monitor and Crew sounds, both off",
      (await visible(monitorSwitch)) && (await monitorSwitch.getAttribute("aria-checked")) === "false" && (await soundSwitch.getAttribute("aria-checked")) === "false",
    );
    await shot(page, "u15-settings.png");

    await page.evaluate(() => {
      localStorage.setItem("kestrel:appearance", JSON.stringify({ separateModes: true, light: { preset: "tidepool" }, dark: { preset: "tidepool" } }));
      localStorage.setItem("kestrel:alert-sound", "positive");
    });
    await page.reload();
    const painted = await page.evaluate(() => ({ dark: document.documentElement.classList.contains("dark"), bg: document.documentElement.style.getPropertyValue("--theme-bg").trim().toLowerCase() }));
    check("a saved appearance that names a removed theme paints the Kestrel palette", painted.bg === (painted.dark ? "#0b0d12" : "#f4f1ea"), painted);
    await page.getByRole("button", { name: "Settings" }).first().click();
    await page.getByRole("navigation", { name: "Settings sections" }).getByText("Notifications").click();
    const chosen = page.locator('[role="radiogroup"][aria-label="Notification sound"] [role="radio"][aria-checked="true"]');
    check("a saved alert sound id that no longer exists falls back to the default, Gate pass", (await visible(chosen)) && (await chosen.count()) === 1 && (await textOf(chosen)).includes("Gate pass"), await textOf(chosen));
    await page.evaluate(() => {
      localStorage.removeItem("kestrel:appearance");
      localStorage.removeItem("kestrel:alert-sound");
    });
    await page.reload();

    const chat = await newChat();
    await say(chat, '#u4b-call write {"path":"plan.md","content":"# Plan\\n"}');
    await idle(chat);
    const toggle = page.getByRole("button", { name: "Toggle swarm graph" });
    check("a chat with a session shows the swarm graph toggle in the composer", await visible(toggle));
    await toggle.click();
    const stage = page.locator(`[data-swarm-graph="${chat}"]`);
    check("the toggle opens the swarm graph on a canvas in place of the messages", (await visible(stage.locator("canvas"), 30_000)) && (await visible(stage.getByText("Swarm graph"))) && (await toggle.getAttribute("aria-pressed")) === "true");
    check("with no crew yet it says no agents are deployed", await visible(stage.getByText("No agents deployed yet")));
    check("the lead stands in the middle and the file it wrote is on the stage", (await visible(page.locator('[data-swarm-node="lead"]'))) && (await visible(page.locator('[data-swarm-node="file:plan.md"]'))));
    await sleep(800);
    const drawn = await probe();
    check("the canvas draws with WebGL", drawn.draws > 20, drawn);
    await shot(page, "u15-stage-empty.png");

    await say(chat, "#u6b-bg");
    const running = page.locator('[data-swarm-node^="run:"][data-status="running"]');
    check("a dispatched specialist appears on the stage, Running", await visible(running, 30_000));
    check("the header counts it as running and goes live", (await visible(page.locator("[data-swarm-counts]").getByText(/[12] running/))) && (await visible(stage.getByText("Live"))));
    check("the empty note is gone once the crew is out", (await stage.getByText("No agents deployed yet").count()) === 0);
    await shot(page, "u15-stage-running.png");
    const done = page.locator('[data-swarm-node^="run:"][data-status="done"]');
    await until(async () => done.count(), (n: number) => n === 2, 40_000);
    check("both specialists move to Complete when their runs finish", (await done.count()) === 2 && (await textOf(page.locator("[data-swarm-counts]"))).includes("2 complete"), await textOf(page.locator("[data-swarm-counts]")));
    await shot(page, "u15-stage-done.png");
    const quiet = await probe();
    check("crew sounds stay silent while off: no audio context, no tone", quiet.contexts === 0 && quiet.tones === 0, quiet);

    const before = (await probe()).draws;
    await sleep(1000);
    const visibleDraws = (await probe()).draws - before;
    await page.evaluate(() => (window as any).__setHidden(true));
    await sleep(400);
    const hiddenStart = (await probe()).draws;
    await sleep(1500);
    const hiddenDraws = (await probe()).draws - hiddenStart;
    await page.evaluate(() => (window as any).__setHidden(false));
    await sleep(600);
    const resumed = (await probe()).draws;
    await sleep(800);
    check("the stage stops drawing while the page is hidden and resumes after", visibleDraws > 30 && hiddenDraws <= 2 && (await probe()).draws - resumed > 10, { visibleDraws, hiddenDraws });

    await page.evaluate(() => localStorage.setItem("kestrel:swarm-sounds", "on"));
    await say(chat, "#u6b-task");
    check("the task joins the stage on the outer ring", await visible(page.locator('[data-swarm-node^="task:"]'), 30_000));
    await visible(page.locator('[data-swarm-node^="task:"][data-status="done"]'), 30_000);
    const loud = await probe();
    check("with crew sounds on, the task's start and finish play cues", loud.contexts === 1 && loud.tones >= 5, loud);
    await shot(page, "u15-stage-task.png");

    await page.locator('[data-swarm-node^="run:"]').filter({ hasText: "Scout" }).first().click();
    check("clicking a specialist on the stage opens its transcript as a tab", (await visible(page.locator("[data-run-page]"))) && (await visible(page.locator("[data-run-page]").getByText(/SCOUT-FOUND-7/))));

    await page.locator("[data-work-area]").getByTitle((await getChat(chat)).title, { exact: true }).click();
    const chip = page.getByRole("button", { name: "Swarm control" });
    check("the chat's footer has the Swarm control chip with its task count", (await visible(chip)) && /Swarm[\s\S]*1 task/.test(await textOf(chip)), await textOf(chip));
    await chip.click();
    const popover = page.locator("[data-swarm-control]");
    check("the popover lists the task as Complete", (await visible(popover.getByText("Swarm control"))) && (await visible(popover.locator('[data-swarm-task="sort-notes"]', { hasText: "Complete" }))));
    await sleep(400);
    await shot(page, "u15-swarm-control.png");
    await popover.locator('[data-swarm-task="sort-notes"]').click();
    check("a task row opens the task's transcript", await visible(page.locator('[data-work-area] [title="Engineer: sort-notes"]')));

    const panel: Pw = await context.newPage();
    watch(panel, "swarm-monitor");
    await panel.setViewportSize({ width: 380, height: 260 });
    await panel.goto(`${stack.api}/#swarm-monitor`);
    const row = panel.locator(`[data-swarm-thread="${chat}"]`);
    check("the swarm monitor page shows the panel with the chat as a finished thread", (await visible(row)) && (await row.getAttribute("data-state")) === "done" && /finished/.test(await textOf(row)), await textOf(panel.locator("[data-swarm-panel]")));
    check("its footer sums the threads", /finished/.test(await textOf(panel.locator("[data-swarm-summary]"))), await textOf(panel.locator("[data-swarm-summary]")));
    await shot(panel, "u15-swarm-monitor-panel.png");
    await page.getByRole("button", { name: "Programs" }).first().click();
    const leftChat = (await page.getByRole("button", { name: "Toggle swarm graph" }).count()) === 0;
    await row.click();
    check("a panel row opens that chat in the main window", leftChat && (await visible(page.getByRole("button", { name: "Toggle swarm graph" }), 10_000)));

    check("no console errors", errors.length === 0, errors);
    console.log(`screenshots: ${SHOTS}`);
  } finally {
    await browser.close();
  }
}

await finish();
