// U9: agent triggers. Trigger folders are written into a workspace the way an agent or the owner would; the bridge's
// runner finds them, runs each check.js in its worker thread, and asks kestrel-api for wakes, which the real
// dispatcher delivers to the agent's conversation session on the fake model. Outcomes are read back through
// kestrel-api, the run projections, the fake model's request log, and the runner's log.jsonl and state files. With
// playwright installed, the woken run is also opened as a run tab in headless Chromium (as u6b does).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Channel, ConversationMessage, Delivery, RunProjection, Workspace } from "../../shared/types.js";
import { check, finish, http, makeWorkspace, PORTS, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U9_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u9-screens");

// playwright is not a dependency (the owner's machine has it globally), so its API is untyped here. Same lookup as u6b.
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
if (typeof playwright !== "string" && process.env.U9_SKIP_BUILD !== "1") {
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

interface LogLine {
  at: string;
  workspace: string;
  agent: string;
  trigger: string;
  event: string;
  result: string;
  detail?: string;
  error?: string;
  ms?: number;
}

const LOG = join(stack.home, "triggers", "log.jsonl");
const logLines = (): LogLine[] => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogLine) : []);
const linesOf = (trigger: string) => logLines().filter((l) => l.trigger === trigger);
const deliveriesOf = async (messageId: string) => (await http<{ deliveries: Delivery[] }>("GET", url(`/api/messages/${messageId}/deliveries`))).body.deliveries;
const wakesOf = async (messageId: string, agentId: string) => (await deliveriesOf(messageId)).filter((d) => d.kind === "trigger" && d.agentId === agentId);
const thread = async (id: string) => (await http<{ root: ConversationMessage; replies: ConversationMessage[] }>("GET", url(`/api/messages/${id}/thread`))).body;
const runOf = async (sessionId: string) => (await http<{ run: RunProjection }>("GET", url(`/api/runs/${sessionId}`))).body.run;
const post = async (channel: Channel, body: string, actor: Record<string, string> = {}) =>
  (await http<{ message: ConversationMessage }>("POST", url(`/api/channels/${channel.id}/messages`), { body, ...actor })).body.message;

const wsDir = makeWorkspace({ "README.md": "triggers test\n" });
const workspace: Workspace = (await http("POST", url("/api/workspaces"), { path: wsDir })).body.workspace;
const createChannel = async (name: string, members: string[]) =>
  (await http<{ channel: Channel }>("POST", url(`/api/workspaces/${workspace.id}/channels`), { name, members })).body.channel;
const tick = await createChannel("tick", ["planner", "analyst"]);
const ops = await createChannel("ops", ["scout", "main", "critic"]);
const data = await createChannel("data", ["analyst"]);
const builds = await createChannel("builds", ["engineer"]);
const stateFile = (agent: string, name: string) => join(stack.home, "triggers", workspace.id, agent, `${name}.json`);

function writeTrigger(agent: string, name: string, meta: string, checkJs: string | null): void {
  const dir = join(wsDir, ".kestrel", "agents", agent, "triggers", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "TRIGGER.md"), `---\n${meta}\n---\n\n${name}\n`);
  if (checkJs !== null) writeFileSync(join(dir, "check.js"), checkJs);
}

const standup = await post(tick, "Standup notes for today");

// The planner's tick trigger is the starter heartbeat: wake on the owner's first unanswered message in #tick.
writeTrigger(
  "planner",
  "morning",
  "every: 60s\ndescription: Morning check",
  `export async function check(event, ctx) {
  if (event.type !== "tick") return null;
  const first = (await ctx.unanswered(0)).find((m) => m.subject_id === ${JSON.stringify(tick.id)});
  if (!first) return null;
  ctx.log("waiting:", first.id);
  return { wake: true, reason: "#u9-say tick-ok", surface: first.surface, subject_id: first.subject_id, message_id: first.id, key: first.id };
}
`,
);
writeTrigger("analyst", "nudge", "every: 1h", `export async function check() { return { wake: true, surface: "channel", subject_id: "builds" }; }\n`);
writeTrigger("planner", "too-fast", "every: 30s", `export async function check() { return true; }\n`);
writeTrigger("scout", "typo", "on: [message]\nmax_wake_per_hour: 3", `export async function check() { return true; }\n`);
writeTrigger("scout", "deploys", "on: [message]", `export async function check(event) { return /deploy/i.test(event.body) ? { wake: true, reason: "#u9-say deploy-seen" } : null; }\n`);
writeTrigger("main", "boom", "on: [message]", `export async function check(event) { if (event.body.includes("boom-now")) throw new Error("boom from check.js"); return null; }\n`);
writeTrigger("main", "stuck", "on: [message]", `export async function check(event) { if (event.body.includes("hang-now")) { while (true) {} } return null; }\n`);
writeTrigger("critic", "muted", "on: [message]\nenabled: false", `export async function check() { return { wake: true, reason: "should never run" }; }\n`);
writeTrigger("analyst", "metrics", "on: [message]", `export async function check(event) { return /metrics/i.test(event.body) ? { wake: true, reason: "#u9-say metrics-seen" } : null; }\n`);
writeTrigger("analyst", "self-echo", "on: [message]\ninclude_self: true", `export async function check(event) { return /selfie/i.test(event.body); }\n`);
writeTrigger(
  "engineer",
  "builds",
  "on: [message]\nmax_wakes_per_hour: 2",
  `export async function check(event, ctx) {
  ctx.state.seen = (ctx.state.seen ?? 0) + 1;
  return /^build \\d/.test(event.body) ? { wake: true, reason: "#u9-say build-seen" } : null;
}
`,
);

// ---- a tick trigger wakes its agent in the thread its check points at ----

const morning = await until(() => linesOf("morning"), (ls) => ls.length > 0);
check("a tick trigger's first tick runs as soon as the runner finds it, and its wake is queued", morning.length === 1 && morning[0].event === "tick" && morning[0].result === "wake", morning);
check("the check's ctx.log lines and ctx.unanswered() result reach log.jsonl", JSON.stringify(morning[0]).includes(`waiting: ${standup.id}`), morning[0]);
const [tickWake] = await until(() => wakesOf(standup.id, "planner"), (ds) => ds.length === 1 && ds[0].status === "completed");
check(
  "the wake is a trigger delivery for the planner on the waiting message, in its conversation session for that thread",
  tickWake?.status === "completed" && tickWake.sessionId === `conv-${standup.id.replace(/^msg-/, "").slice(0, 8)}-planner` && tickWake.trigger?.name === "morning" && tickWake.trigger.reason === "#u9-say tick-ok" && tickWake.depth === 0,
  tickWake,
);
const standupThread = await until(() => thread(standup.id), (t) => t.replies.some((r) => r.actorId === "planner"));
check("the woken planner answers in the thread through channels", standupThread.replies.some((r) => r.actorId === "planner" && r.body === "heard tick-ok"), standupThread.replies);
const tickRun = await runOf(tickWake.sessionId);
const causeRow = tickRun.messages.find((m) => m.meta?.kind === "trigger");
check("the run is labelled as woken by the trigger, with its name and reason", causeRow?.role === "user" && causeRow.text === "morning · #u9-say tick-ok", tickRun.messages.map((m) => [m.role, m.meta, m.text.slice(0, 60)]));
const tickTurn = stack.fakeRequests().find((r) => (r.userTexts.at(-1) ?? "").includes(`Your own trigger "morning" woke you`));
check(
  "the model gets the trigger turn: which trigger, why, and the message it points at",
  Boolean(tickTurn?.userTexts.at(-1)?.includes("The message your trigger points at:") && tickTurn.userTexts.at(-1)?.includes("Standup notes for today") && tickTurn.tools.includes("channels")),
  tickTurn?.userTexts.at(-1),
);
const nudge = await until(() => linesOf("nudge"), (ls) => ls.length > 0);
check("a wake into a channel the agent is not in is declined, and the reason is logged", nudge[0]?.result === "wake-declined" && nudge[0].detail === "analyst is not a member of #builds", nudge);

// ---- TRIGGER.md files that are wrong are refused with a reason, once ----

const invalid = await until(() => logLines().filter((l) => l.result === "invalid"), (ls) => ls.length >= 2);
const tooFast = invalid.find((l) => l.trigger === "too-fast");
const typo = invalid.find((l) => l.trigger === "typo");
check("every below 60 seconds is refused, not clamped", tooFast?.event === "load" && Boolean(tooFast.error?.includes("the shortest is 60s")), invalid);
check("an unknown frontmatter field is refused and named", Boolean(typo?.error?.includes(`unknown field "max_wake_per_hour"`)), invalid);
check("a refused trigger's check never runs", !existsSync(stateFile("planner", "too-fast")) && !existsSync(stateFile("scout", "typo")));

// ---- a message trigger fires on a matching post and not on others; a disabled trigger never runs ----

const idle = await post(ops, "nothing to see here");
const deploy = await post(ops, "the deploy is broken");
const [deployWake] = await until(() => wakesOf(deploy.id, "scout"), (ds) => ds.length === 1 && ds[0].status === "completed");
check("a matching channel post wakes the message trigger's agent on that message", deployWake?.trigger?.name === "deploys" && deployWake.messageId === deploy.id, deployWake);
check("a post the check does not match wakes nobody and is not logged", (await wakesOf(idle.id, "scout")).length === 0 && !logLines().some((l) => l.event === `message:${idle.id}`));
const deployThread = await until(() => thread(deploy.id), (t) => t.replies.some((r) => r.actorId === "scout"));
check("the woken scout answers in the post's thread", deployThread.replies.some((r) => r.actorId === "scout" && r.body === "heard deploy-seen"), deployThread.replies);
check(
  "a disabled trigger never runs: no wake, no log line, no state",
  (await wakesOf(deploy.id, "critic")).length === 0 && (await wakesOf(idle.id, "critic")).length === 0 && linesOf("muted").length === 0 && !existsSync(stateFile("critic", "muted")),
);

// ---- a check that throws or hangs is logged and blocks neither the other triggers nor the bridge ----

const hostile = await post(ops, "deploy again, hang-now boom-now");
const latencies: Array<{ at: number; ms: number }> = [];
const watchUntil = Date.now() + 4000;
while (Date.now() < watchUntil) {
  const started = Date.now();
  const res = await fetch(`http://127.0.0.1:${PORTS.bridge}/api/health`);
  latencies.push({ at: started, ms: Date.now() - started });
  if (!res.ok) break;
  await sleep(100);
}
const stuck = await until(() => linesOf("stuck"), (ls) => ls.length > 0);
const boom = await until(() => linesOf("boom"), (ls) => ls.length > 0);
check("a check that never returns is stopped after 2 s and logged", stuck[0]?.result === "error" && stuck[0].error === "check timed out after 2000ms" && (stuck[0].ms ?? 0) >= 2000, stuck);
check("a check that throws is logged with its error", boom[0]?.result === "error" && Boolean(boom[0].error?.includes("boom from check.js")), boom);
const hangStart = Date.parse(stuck[0].at);
const duringHang = latencies.filter((l) => l.at >= hangStart && l.at <= hangStart + (stuck[0].ms ?? 0));
check(
  "the bridge keeps answering while a check spins in its worker",
  duringHang.length >= 5 && duringHang.every((l) => l.ms < 250),
  { duringHang: duringHang.length, slowest: Math.max(...latencies.map((l) => l.ms)) },
);
const [hostileWake] = await until(() => wakesOf(hostile.id, "scout"), (ds) => ds.length === 1);
const scoutLine = linesOf("deploys").find((l) => l.event === `message:${hostile.id}`);
check(
  "a trigger checked after the hung one still runs on the same message and wakes its agent",
  hostileWake?.trigger?.name === "deploys" && scoutLine?.result === "wake" && Date.parse(scoutLine.at) >= hangStart + (stuck[0].ms ?? 0),
  { hostileWake, scoutLine, stuck: stuck[0] },
);

// ---- include_self ----

const ownPost = await post(data, "metrics are in", { actorKind: "agent", actorId: "analyst" });
const ownerAsk = await post(data, "metrics please");
const [metricsWake] = await until(() => wakesOf(ownerAsk.id, "analyst"), (ds) => ds.length === 1);
check("a message trigger wakes on someone else's matching post", metricsWake?.trigger?.name === "metrics", metricsWake);
check("include_self: false ignores the agent's own matching post", (await wakesOf(ownPost.id, "analyst")).length === 0 && !linesOf("metrics").some((l) => l.event === `message:${ownPost.id}`));
const selfie = await post(data, "selfie time", { actorKind: "agent", actorId: "analyst" });
const [selfWake] = await until(() => wakesOf(selfie.id, "analyst"), (ds) => ds.length === 1);
check("include_self: true lets the agent's own post reach its check", selfWake?.trigger?.name === "self-echo", selfWake);

// ---- the hourly budget, and a bridge restart that keeps it ----

const buildPosts = [await post(builds, "build 1 started"), await post(builds, "build 2 started"), await post(builds, "build 3 started")];
const buildLines = await until(() => linesOf("builds"), (ls) => ls.length >= 3);
check(
  "max_wakes_per_hour: 2 queues two wakes, then refuses the third as over budget",
  JSON.stringify(buildLines.map((l) => [l.event, l.result])) === JSON.stringify(buildPosts.map((p, i) => [`message:${p.id}`, i < 2 ? "wake" : "over-budget"])),
  buildLines,
);
const buildWakes = await until(
  async () => (await Promise.all(buildPosts.map((p) => wakesOf(p.id, "engineer")))).flat(),
  (ds) => ds.length === 2 && ds.every((d) => d.status === "completed"),
);
check("only the two wakes inside the budget became deliveries", buildWakes.length === 2 && buildWakes.every((d) => d.status === "completed"), buildWakes);
await until(async () => (await Promise.all(buildPosts.slice(0, 2).map((p) => thread(p.id)))).every((t) => t.replies.some((r) => r.actorId === "engineer")), (ok) => ok);

// ---- the woken run in the UI: its run tab opens with the "Woken by trigger" row ----

if (typeof playwright === "string") {
  console.log(`SKIP browser part: ${playwright}. The run label was checked over HTTP only.`);
} else {
  mkdirSync(SHOTS, { recursive: true });
  const browser = await playwright.chromium.launch({ executablePath: playwright.executablePath });
  try {
    const page: Pw = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    const errors: string[] = [];
    page.on("console", (m: Pw) => m.type() === "error" && errors.push(m.text()));
    page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.goto(`${stack.api}/`);
    await page.evaluate(([wsId, key]: [string, string]) => {
      const tabs = JSON.parse(localStorage.getItem("kestrel:tabs") ?? "{}") as Record<string, string[]>;
      tabs[wsId] = [...(tabs[wsId] ?? []), key];
      localStorage.setItem("kestrel:tabs", JSON.stringify(tabs));
    }, [workspace.id, `run:${tickWake.sessionId}`]);
    await page.reload();
    await page.locator('[data-work-area] [title="Planner: thread"]').first().click({ timeout: 20_000 });
    const row = page.locator("[data-run-page]").getByText("Woken by trigger");
    const shown = await row.first().waitFor({ state: "visible", timeout: 20_000 }).then(() => true, () => false);
    const rowText = shown ? ((await row.first().locator("..").innerText()) as string) : "";
    await page.screenshot({ path: join(SHOTS, "u9-woken-by-trigger.png") });
    check("the planner's run tab shows the row \"Woken by trigger\" with the trigger and its reason", shown && rowText.includes("morning · #u9-say tick-ok"), rowText);
    check("no console errors", errors.length === 0, errors);
    console.log(`screenshots: ${SHOTS}`);
  } finally {
    await browser.close();
  }
}

check("a refused trigger is logged once per bridge start, not on every scan", logLines().filter((l) => l.result === "invalid").length === 2, logLines().filter((l) => l.result === "invalid"));

await stack.restartBridge();
const build4 = await post(builds, "build 4 started");
const afterRestart = await until(() => linesOf("builds").find((l) => l.event === `message:${build4.id}`), (l) => l !== undefined);
check("after a bridge restart the budget still holds: the next matching post is over budget", afterRestart?.result === "over-budget" && (await wakesOf(build4.id, "engineer")).length === 0, afterRestart);
const buildState = JSON.parse(readFileSync(stateFile("engineer", "builds"), "utf8")) as { state: { seen: number }; stats: { wakes: number; wakeTimes: number[] } };
check(
  "the budget ledger and ctx.state live in the trigger's state file, outside the workspace",
  buildState.stats.wakes === 2 && buildState.stats.wakeTimes.length === 2 && buildState.state.seen >= 4 && !existsSync(join(wsDir, ".kestrel", "agents", "engineer", "triggers", "builds", "log.jsonl")),
  buildState,
);
await sleep(1500);
check(
  "a restart does not re-run a tick that already ran within its interval",
  linesOf("morning").length === 1 && linesOf("nudge").length === 1 && (await wakesOf(standup.id, "planner")).length === 1,
  { morning: linesOf("morning"), nudge: linesOf("nudge") },
);

await finish();
