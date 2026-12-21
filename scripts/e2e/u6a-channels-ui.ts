// U6a: the channels UI in a real (headless) Chromium against kestrel-api serving the production build. A stub bridge
// answers deliveries the way the U4b bridge will, so the status line shows every outcome: triaging, replied, reacted,
// stayed quiet (with its reason), failed. Without playwright-core or a Chromium the same flows run over HTTP only.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Channel, ConversationMessage, Delivery, DeliveryPayload, Issue, Workspace } from "../../shared/types.js";
import { check, finish, http, makeWorkspace, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U6A_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u6a-screens");
const ASK = "Can someone sanity-check the eval plan before I run it?";
const TRIAGE: Record<string, Record<string, string>> = {
  planner: { decision: "reply", body: "Plan reads fine; add a placebo arm so the noise floor is measured." },
  engineer: { decision: "react", feeling: "agree" },
  analyst: { decision: "silent", reason: "not my area" },
};

let api = "";
const held: ServerResponse[] = [];
const stub = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const { delivery, message, channel } = JSON.parse(Buffer.concat(chunks).toString()) as DeliveryPayload;
  if (message.body.includes("eval plan")) {
    if (delivery.agentId === "main") return void held.push(res);
    if (delivery.agentId === "scout") return void res.writeHead(400).end("scout is offline");
    if (delivery.kind === "listen" && TRIAGE[delivery.agentId]) {
      await http("POST", `${api}/api/messages/${message.id}/respond`, { agentId: delivery.agentId, deliveryId: delivery.id, ...TRIAGE[delivery.agentId] });
    }
    if (delivery.kind === "reply" && delivery.agentId === "critic") {
      await http("POST", `${api}/api/channels/${channel.id}/messages`, {
        actorKind: "agent",
        actorId: "critic",
        parentId: message.id,
        deliveryId: delivery.id,
        body: "Two holes: the pilot has no noise floor yet, and **case 7** leaks the label.",
      });
    }
  }
  res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
});
await new Promise<void>((done) => stub.listen(0, "127.0.0.1", done));

Object.assign(process.env, {
  KESTREL_DELIVERY_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}/internal/deliveries`,
  KESTREL_DISPATCH_INTERVAL_MS: "100",
  KESTREL_DISPATCH_CONCURRENCY: "6",
});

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
if (typeof playwright !== "string" && process.env.U6A_SKIP_BUILD !== "1") {
  const build = spawnSync(join(ROOT, "node_modules", ".bin", "vite"), ["build", "--logLevel", "error"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error("vite build failed");
}

const stack = await startStack();
api = stack.api;
const url = (path: string) => `${api}${path}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(150);
    value = await read();
  }
  return value;
}

const ws = (await http<{ workspace: Workspace }>("POST", url("/api/workspaces"), { path: makeWorkspace({ "README.md": "# u6a\n" }) })).body.workspace;
check("a workspace is created for the check", Boolean(ws?.id), ws);
const listChannels = async () => (await http<{ channels: Channel[] }>("GET", url(`/api/workspaces/${ws.id}/channels`))).body.channels;
const topLevel = async (cid: string) => (await http<{ messages: ConversationMessage[] }>("GET", url(`/api/channels/${cid}/messages`))).body.messages;
const thread = async (mid: string) => (await http<{ root: ConversationMessage; replies: ConversationMessage[] }>("GET", url(`/api/messages/${mid}/thread`))).body;
const issues = async () => (await http<{ issues: Issue[] }>("GET", url(`/api/workspaces/${ws.id}/issues`))).body.issues;
const general = (await listChannels())[0];

if (typeof playwright === "string") {
  console.log(`SKIP browser part: ${playwright}. Running the UI's calls over HTTP; no screenshots.`);
  const posted = await http<{ message: ConversationMessage; deliveries: Delivery[] }>("POST", url(`/api/channels/${general.id}/messages`), { body: `${ASK} @critic` });
  check("owner post with @critic creates a reply delivery for critic", posted.body.deliveries.some((d) => d.agentId === "critic" && d.kind === "reply"), posted.body);
  const mid = posted.body.message.id;
  const reacted = await http<{ message: ConversationMessage }>("POST", url(`/api/messages/${mid}/react`), { emoji: "👍" });
  const unreacted = await http<{ message: ConversationMessage }>("POST", url(`/api/messages/${mid}/unreact`), { emoji: "👍" });
  check("react then unreact as the owner", reacted.body.message.reactions.some((r) => r.actorIds.includes("owner")) && !unreacted.body.message.reactions.some((r) => r.actorIds.includes("owner")));
  await http("POST", url(`/api/channels/${general.id}/messages`), { body: "Thanks both.", parentId: mid });
  check("owner thread reply lands in the thread", (await thread(mid)).replies.some((r) => r.actorKind === "human"));
  const created = await http<{ channel: Channel }>("POST", url(`/api/workspaces/${ws.id}/channels`), { name: "eval-results", purpose: "numbers", members: ["critic"] });
  check("channel created with chosen members", created.status === 201 && created.body.channel.memberIds.join() === "critic", created.body);
  const issue = await http<{ issue: Issue }>("POST", url(`/api/workspaces/${ws.id}/issues`), { title: "Wire the bridge", assigneeId: "engineer" });
  const moved = await http<{ issue: Issue }>("PATCH", url(`/api/issues/${issue.body.issue.id}`), { status: "in_progress" });
  check("issue created and moved", moved.body.issue.status === "in_progress", moved.body);
} else {
  mkdirSync(SHOTS, { recursive: true });
  const browser = await playwright.chromium.launch({ executablePath: playwright.executablePath });
  const page: Pw = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const errors: string[] = [];
  page.on("console", (m: Pw) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e: Error) => errors.push(e.message));
  const visible = async (locator: Pw, timeout = 15_000) => locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);

  await page.goto(`${api}/`);
  const generalRow = page.locator('[data-channel-row="general"]');
  check("sidebar lists #general under Channels", await visible(generalRow));
  await generalRow.locator("button").first().click();
  check("#general opens as a work-area tab with its header", (await visible(page.locator("h1", { hasText: "general" }))) && (await visible(page.locator('[data-work-area] [title="#general"]'))));

  const composer = page.getByRole("textbox", { name: "Brief the crew in #general…" });
  await composer.click();
  await composer.pressSequentially(`${ASK} @cri`);
  const options = page.getByRole("option");
  check("typing @cri suggests Critic", (await visible(options.filter({ hasText: "Critic" }))) && (await options.count()) === 1);
  await composer.press("Enter");
  check("Enter inserts the mention as @critic", (await composer.inputValue()) === `${ASK} @critic `, await composer.inputValue());
  await composer.press("Enter");

  const row = page.locator("[data-message-id]", { hasText: "sanity-check" }).first();
  check("the owner's message appears with a @Critic chip", (await visible(row)) && (await visible(row.locator('a[href="#mention-critic"]', { hasText: "@Critic" }))));
  const status = row.locator("[data-delivery-status]");
  check("the delivery status line appears under the message", await visible(status));
  const outcome = (kind: string) => status.locator(`[data-outcome="${kind}"]`);
  const line = await until(async () => (await status.count()) ? await status.innerText() : "", (t) => /failed/.test(t) && /reacted/.test(t) && / and \w+ replied/.test(t) && /stayed quiet/.test(t), 20_000);
  const settled = line.length > 0;
  const texts = Object.fromEntries(
    await Promise.all(["triaging", "replied", "reacted", "silent", "failed"].map(async (k) => [k, (await outcome(k).count()) ? await outcome(k).innerText() : ""])),
  );
  check(
    "status line shows who is triaging, who replied, who reacted, who stayed quiet and who failed",
    settled &&
      texts.triaging.includes("Kestrel is triaging") &&
      /Critic and Planner replied|Planner and Critic replied/.test(texts.replied) &&
      texts.reacted.includes("Engineer reacted") &&
      texts.reacted.includes("👍") &&
      texts.silent.includes("Analyst stayed quiet") &&
      texts.failed.includes("Scout failed to answer"),
    texts,
  );
  check("the quiet agent's reason is on hover", (await outcome("silent").getAttribute("title")) === "Analyst: not my area", await outcome("silent").getAttribute("title"));
  check("the failure's error is on hover", ((await outcome("failed").getAttribute("title")) ?? "").startsWith("Scout: "), await outcome("failed").getAttribute("title"));
  await page.screenshot({ path: join(SHOTS, "u6a-channel.png") });

  const mid = (await row.getAttribute("data-message-id")) as string;
  const pill = row.locator('[data-reaction="👍"]');
  await row.hover();
  await row.getByRole("button", { name: "React Agree" }).click();
  check(
    "reacting adds the owner to the 👍 pill",
    (await until(async () => pill.getAttribute("aria-pressed"), (v) => v === "true")) === "true" && (await pill.innerText()).includes("2"),
    await pill.innerText(),
  );
  await pill.click();
  const afterUnreact = await until(async () => pill.getAttribute("aria-pressed"), (v) => v === "false");
  const serverReactions = (await http<{ message: ConversationMessage }>("GET", url(`/api/messages/${mid}`))).body.message.reactions;
  check(
    "clicking the pill again removes only the owner's reaction",
    afterUnreact === "false" && (await pill.innerText()).includes("1") && serverReactions.find((r) => r.emoji === "👍")?.actorIds.join() === "engineer",
    serverReactions,
  );

  await row.locator("[data-thread-summary]").click();
  const panel = page.getByRole("complementary", { name: "Thread in #general" });
  check(
    "the reply count opens the thread with Critic's and Planner's replies",
    (await visible(panel)) && (await visible(panel.getByText("case 7"))) && (await visible(panel.getByText("placebo arm"))),
  );
  const replyBox = panel.getByRole("textbox", { name: "Write a thread reply…" });
  await replyBox.click();
  await replyBox.pressSequentially("Thanks both, adding the placebo arm.");
  await replyBox.press("Enter");
  const ownerReply = panel.locator("[data-message-id]", { hasText: "adding the placebo arm" });
  check(
    "the owner's thread reply shows in the panel, is stored in the thread, and gets its own status line",
    (await visible(ownerReply)) && (await visible(ownerReply.locator("[data-delivery-status]"))) && (await thread(mid)).replies.some((r) => r.actorKind === "human"),
  );
  await sleep(2000);
  await page.screenshot({ path: join(SHOTS, "u6a-thread.png") });
  await panel.getByRole("button", { name: "Close thread" }).click();

  await page.getByRole("button", { name: "New channel" }).click();
  const dialog = page.getByRole("dialog", { name: "Create a channel" });
  await dialog.getByRole("textbox", { name: "Channel name" }).fill("Eval Results");
  check("the dialog previews the slug", await visible(dialog.getByText("#eval-results")));
  await dialog.getByRole("textbox", { name: "Channel purpose" }).fill("Numbers and links only");
  await dialog.getByRole("checkbox", { name: /Scout/ }).click();
  await page.screenshot({ path: join(SHOTS, "u6a-new-channel.png") });
  await dialog.getByRole("button", { name: "Create channel" }).click();
  const created = (await until(listChannels, (cs) => cs.some((c) => c.name === "eval-results"))).find((c) => c.name === "eval-results");
  check(
    "creating a channel stores it without the unchecked agent and opens it",
    Boolean(created) && !created!.memberIds.includes("scout") && created!.memberIds.length === 5 && created!.purpose === "Numbers and links only" &&
      (await visible(page.locator("h1", { hasText: "eval-results" }))) &&
      (await visible(page.locator('[data-channel-row="eval-results"]'))),
    created,
  );

  await http("POST", url(`/api/channels/${general.id}/messages`), { actorKind: "agent", actorId: "scout", body: "Back online. Anything for me?" });
  check("an agent post in #general marks it unread in the sidebar", await visible(generalRow.getByLabel("Unread"), 20_000));

  await page.locator('[data-work-area] [title="#eval-results"]').locator("xpath=..").getByRole("button", { name: /Close tab/ }).click();
  check("closing the #eval-results tab falls back to #general, which clears its unread dot", (await visible(page.locator("h1", { hasText: "general" }))) && (await until(async () => generalRow.getByLabel("Unread").count(), (n) => n === 0)) === 0);

  await page.getByRole("button", { name: "Issues", exact: true }).click();
  await page.getByRole("textbox", { name: "New issue title" }).fill("Wire the bridge to deliveries");
  await page.getByRole("button", { name: "Assignee for the new issue" }).click();
  await page.getByRole("menuitem", { name: "Engineer" }).click();
  await page.getByRole("button", { name: "Create issue" }).click();
  const issueRow = page.locator('[data-issue-key="KES-1"]');
  check("a created issue shows its key, title, status and assignee", (await visible(issueRow)) && /Wire the bridge to deliveries[\s\S]*Todo[\s\S]*Engineer/.test(await issueRow.innerText()), await issueRow.innerText().catch(() => ""));
  await issueRow.getByRole("button", { name: /Status of KES-1/ }).click();
  await page.getByRole("menuitem", { name: "In progress" }).click();
  const stored = await until(issues, (xs) => xs[0]?.status === "in_progress");
  check(
    "changing the status updates the row and the store",
    (await visible(issueRow.locator('[data-status="in_progress"]'))) && stored[0]?.status === "in_progress" && stored[0]?.assigneeId === "engineer",
    stored,
  );
  await page.screenshot({ path: join(SHOTS, "u6a-issues.png") });

  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${mod}+1`);
  check("mod+1 opens the first tab, a channel", await visible(page.locator("h1", { hasText: "general" })));
  await page.getByRole("button", { name: "Issues", exact: true }).click();
  await generalRow.locator("button").first().click();
  await visible(page.locator("h1", { hasText: "general" }));
  await page.keyboard.press(`${mod}+w`);
  check("mod+w closes the channel tab", (await until(async () => page.locator('[data-work-area] [title="#general"]').count(), (n) => n === 0)) === 0);

  check("no console errors", errors.length === 0, errors);
  console.log(`screenshots: ${SHOTS}`);
  await browser.close();
}

for (const res of held) res.destroy();
stub.close();
await finish();
