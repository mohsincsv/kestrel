// U13: Kestrel's tools and crew rows in Claude Code chats. The real `claude` binary is
// never run: a stub (scripts/e2e/stub-claude.mjs) sits in KESTREL_CLAUDE_BIN and on PATH. Part A drives kestrel-mcp over
// stdio against the running stack, the way Claude Code would. Part B sends Claude Code chat turns through the bridge, where
// the stub starts kestrel-mcp from the run's own --mcp-config. Part C checks the chat in headless Chromium.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ChatSession, ConversationMessage, Delivery, Issue, StreamEvent, Workspace } from "../../shared/types.js";
import { check, childLogs, finish, http, makeWorkspace, openStream, PORTS, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U13_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u13-screens");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The stub goes in KESTREL_CLAUDE_BIN, which resolveClaudeBinary tries first, and first on PATH, before the stack starts.
const scratch = mkdtempSync(join(tmpdir(), "kestrel-u13-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
mkdirSync(join(scratch, "bin"));
const stub = join(scratch, "bin", "claude");
writeFileSync(stub, `#!/bin/sh\nexec "${process.execPath}" "${join(ROOT, "scripts", "e2e", "stub-claude.mjs")}" "$@"\n`, { mode: 0o755 });
const stubLog = join(scratch, "stub-claude.jsonl");
Object.assign(process.env, { KESTREL_CLAUDE_BIN: stub, PATH: `${join(scratch, "bin")}:${process.env.PATH}`, STUB_CLAUDE_LOG: stubLog, KESTREL_DISPATCH_INTERVAL_MS: "100" });

// playwright is not a dependency (the owner's machine has it globally), so its API is untyped here.
type Pw = any;
async function loadPlaywright(): Promise<{ chromium: Pw; executablePath?: string } | string> {
  const candidates = [process.env.PLAYWRIGHT_CORE, "playwright-core", "playwright", "/opt/homebrew/lib/node_modules/playwright/node_modules/playwright-core/index.mjs", "/usr/local/lib/node_modules/playwright/node_modules/playwright-core/index.mjs"].filter((c): c is string => Boolean(c));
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
if (typeof playwright !== "string" && process.env.U13_SKIP_BUILD !== "1") {
  const build = spawnSync(join(ROOT, "node_modules", ".bin", "vite"), ["build", "--logLevel", "error"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error("vite build failed");
}

const stack = await startStack();
const url = (path: string) => `${stack.api}${path}`;
const bridge = `http://127.0.0.1:${PORTS.bridge}`;

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(150);
    value = await read();
  }
  return value;
}

const wsDir = makeWorkspace({ "notes.md": "The pilot review is due on Friday.\n" });
const ws = (await http<{ workspace: Workspace }>("POST", url("/api/workspaces"), { path: wsDir })).body.workspace;
const newChat = async (engine: "pi" | "claude-code") => (await http<{ chat: ChatSession }>("POST", url(`/api/workspaces/${ws.id}/chats`), { engine })).body.chat;
const getChat = async (id: string) => (await http<{ chat: ChatSession & { running: boolean } }>("GET", url(`/api/chats/${id}`))).body.chat;
const lastReply = async (id: string) => (await getChat(id)).messages.at(-1)!;
const cc = await newChat("claude-code");
const piChat = await newChat("pi");

type Called = { text: string; isError: boolean };
async function mcp(chatId: string) {
  const env = { ...process.env, KESTREL_API: bridge, KESTREL_CHAT_ID: chatId, KESTREL_WORKSPACE: wsDir, KESTREL_HOME: stack.home } as Record<string, string>;
  const client = new Client({ name: "u13", version: "0" });
  await client.connect(new StdioClientTransport({ command: join(ROOT, "node_modules", ".bin", "tsx"), args: [join(ROOT, "server", "extensions", "kestrel-mcp.ts")], env, stderr: "ignore" }));
  const call = async (name: string, args: Record<string, unknown>): Promise<Called> => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: Boolean(r.isError) };
  };
  return { client, call };
}

// ---------- Part A: kestrel-mcp over stdio, as Claude Code drives it ----------

const BRIDGE_TOOLS = ["python", "channels", "issues", "update_plan", "set_session_name", "documents", "swarm"];
const A = await mcp(cc.id);
{
  await http("POST", url(`/api/chats/${piChat.id}/messages`), { prompt: "hello" });
  const offered = await until(async () => stack.fakeRequests().find((r) => r.tools.includes("python")), Boolean);
  const piSpecs = new Map((offered?.toolSpecs ?? []).map((t) => [t.function?.name, t.function]));
  const listed = (await A.client.listTools()).tools;
  check(
    "a Claude Code chat's tool server lists the six local tools plus python, channels, issues, update_plan, set_session_name, documents and swarm",
    isDeepStrictEqual(listed.map((t) => t.name).sort(), ["ask_user", "board", "goal", "memory", "notify", "workspace_init", ...BRIDGE_TOOLS].sort()),
    listed.map((t) => t.name),
  );
  const differ = BRIDGE_TOOLS.filter((name) => {
    const mine = listed.find((t) => t.name === name);
    const pi = piSpecs.get(name);
    return !mine || !pi || mine.description !== pi.description || !isDeepStrictEqual(mine.inputSchema, pi.parameters);
  });
  check("each bridge tool has the exact description and schema a pi chat's model is offered", differ.length === 0, differ);
}

{
  const first = await A.call("python", { code: "x = 6 * 7\nprint(x)", timeout: 30 });
  const second = await A.call("python", { code: "print(x + 1)", timeout: 30 });
  check("python runs a cell in the chat's kernel and reads like a pi chat's result", !first.isError && /^status: success · cell \d+\n42\n$/.test(first.text), first);
  check("the next call sees the variable the first one set", !second.isError && /\n43\n$/.test(second.text), second);
  const where = await A.call("python", { code: "import os\nprint(os.environ['KESTREL_SESSION_ID'])\nprint(os.getcwd())", timeout: 30 });
  check("the kernel belongs to the chat id and runs in the workspace", where.text.includes(`\n${cc.id}\n${realpathSync(wsDir)}\n`), where);
  const boom = await A.call("python", { code: "1/0", timeout: 30 });
  check("a failing cell is an error that names the exception", boom.isError && /^status: error · cell \d+ · ZeroDivisionError: division by zero/.test(boom.text), boom);
  const zero = await A.call("python", { code: "print(1)", timeout: 0 });
  check("a timeout of 0 is refused by the schema, naming the field", zero.isError && /timeout/.test(zero.text) && !zero.text.startsWith("status:"), zero);
}

{
  const posted = await A.call("channels", { action: "post", channel: "general", body: "Hello from the Claude Code lead" });
  const id = /^Posted in #general as (msg-\S+)\.$/.exec(posted.text)?.[1];
  const message = id ? (await http<{ message: ConversationMessage }>("GET", url(`/api/messages/${id}`))).body.message : undefined;
  check("channels posts in #general as the lead", !posted.isError && message?.actorKind === "agent" && message.actorId === "main", { posted, message });
  const deliveries = id ? await until(async () => (await http<{ deliveries: Delivery[] }>("GET", url(`/api/messages/${id}/deliveries`))).body.deliveries, (d) => d.length > 0) : [];
  check(
    "the post creates a delivery for each other member, starting a chain at depth 1",
    deliveries.length > 0 && deliveries.every((d) => d.depth === 1 && d.agentId !== "main" && d.kind === "listen"),
    deliveries.map((d) => ({ agent: d.agentId, kind: d.kind, depth: d.depth })),
  );
  const nope = await A.call("channels", { action: "post", channel: "nope", body: "x" });
  check("posting to a channel that does not exist says which channels there are", nope.isError && /There's no channel "nope"\. Channels here: #general/.test(nope.text), nope);
  const noTarget = await A.call("channels", { action: "reply", body: "x" });
  check("a reply from a chat without message_id says the field is required", noTarget.isError && noTarget.text === "`message_id` is required for reply.", noTarget);
  const unbuilt = await A.call("channels", { action: "pin", message_id: id ?? "msg-x" });
  check("an action Kestrel has not built says so", unbuilt.isError && /isn't built in Kestrel yet/.test(unbuilt.text), unbuilt);
}

{
  const filed = await A.call("issues", { action: "create", title: "Check the pilot numbers", body: "Raised from a Claude Code chat." });
  const key = /^Filed (\S+) \[todo\] Check the pilot numbers\.$/.exec(filed.text)?.[1];
  const commented = await A.call("issues", { action: "comment", issue: key ?? "", body: "First pass done." });
  const issues = (await http<{ issues: Issue[] }>("GET", url(`/api/workspaces/${ws.id}/issues`))).body.issues;
  const issue = issues.find((i) => i.key === key);
  const comments = issue ? (await http<{ comments: ConversationMessage[] }>("GET", url(`/api/issues/${issue.id}`))).body.comments : [];
  check("issues files an issue", !filed.isError && Boolean(issue), filed);
  check("issues comments on it as the lead", !commented.isError && /^Commented on \S+ as msg-/.test(commented.text) && comments.length === 1 && comments[0].actorId === "main" && comments[0].body === "First pass done.", { commented, comments });
  const missing = await A.call("issues", { action: "comment", issue: "KES-999", body: "x" });
  check("commenting on an issue that does not exist says so", missing.isError && missing.text === `There's no issue "KES-999" in this workspace.`, missing);
}

{
  const plan = [
    { step: "Read the notes", status: "completed" },
    { step: "Run the numbers", status: "in_progress" },
    { step: "Report back", status: "pending" },
  ];
  const saved = await A.call("update_plan", { plan });
  check("update_plan saves the plan and says where it stands", !saved.isError && saved.text === "Plan saved: 1 of 3 done; now: Run the numbers.", saved);
  const two = await A.call("update_plan", { plan: plan.map((s) => ({ ...s, status: "in_progress" })) });
  check("two steps in progress are refused", two.isError && two.text === "At most one step can be in_progress.", two);

  const stream = await openStream(url(`/api/chats/${cc.id}/stream`));
  const renamed = await A.call("set_session_name", { title: "Pilot numbers check" });
  const event = await stream.next((e) => e.type === "session_info_changed", 5000).catch(() => null);
  stream.close();
  check("set_session_name renames the chat", !renamed.isError && (await getChat(cc.id)).title === "Pilot numbers check", renamed);
  check("and tells the UI with session_info_changed", event?.type === "session_info_changed" && event.title === "Pilot numbers check", event);
  const long = await A.call("set_session_name", { title: "x".repeat(81) });
  check("a title over 80 characters is refused by the schema", long.isError && /title/.test(long.text) && (await getChat(cc.id)).title === "Pilot numbers check", long);
}

{
  const other = await mcp(piChat.id);
  const names = (await other.client.listTools()).tools.map((t) => t.name);
  const refused = await other.call("python", { code: "print(1)", timeout: 5 });
  check("a tool server started for a pi chat lists only the six local tools", !names.some((n) => BRIDGE_TOOLS.includes(n)), names);
  check("and its bridge tool calls are refused in words", refused.isError && refused.text === "chatId must name a Claude Code chat", refused);
  await other.client.close();
}

{
  const B = await mcp(cc.id);
  void B.call("python", { code: "import time\nstage = 'started'\ntime.sleep(20)\nstage = 'finished'", timeout: 60 }).catch(() => null);
  await sleep(2000);
  await B.client.close();
  const t0 = Date.now();
  const after = await A.call("python", { code: "print(stage)", timeout: 10 });
  const took = Date.now() - t0;
  check("when the tool server goes away mid-cell, the bridge interrupts the cell and the kernel keeps its state", /\nstarted\n$/.test(after.text) && took < 8000, { after, took });
}
await A.client.close();

// ---------- Part B: Claude Code chat turns through the bridge, with the stub as `claude` ----------

const pyLoop = JSON.stringify({ code: "import time\nfor i in range(3):\n    print('tick', i, x)\n    time.sleep(0.5)", timeout: 30 });
{
  const stream = await openStream(url(`/api/chats/${cc.id}/stream`));
  const sent = await http<{ assistantMessageId: string }>("POST", url(`/api/chats/${cc.id}/messages`), { prompt: `#cc-tool python ${pyLoop}\nCounted to three.` });
  const start = await stream.next((e): e is Extract<StreamEvent, { type: "tool_start" }> => e.type === "tool_start", 20_000);
  const progress = await stream.next((e) => e.type === "tool_progress" && e.id === start.id && /tick 0 42/.test(e.output), 20_000).catch(() => null);
  const result = await stream.next((e): e is Extract<StreamEvent, { type: "tool_result" }> => e.type === "tool_result" && e.id === start.id, 20_000);
  await stream.next((e) => e.type === "run_end", 20_000);
  stream.close();
  const tool = (await lastReply(cc.id)).tools?.[0];
  check("a Claude Code turn's mcp__kestrel__python call reaches the chat as python, the pi name", sent.status === 202 && start.name === "python" && tool?.name === "python", { start, tool: tool?.name });
  check("the running cell's output streams as tool_progress before the result", progress !== null && result.output.includes("tick 2 42"), { progress, result });
  check("the kernel kept x from the calls made over stdio, across tool server processes", /tick 0 42/.test(result.output), result.output);
  check(
    "the stored call is done, carries no stale progress, and has its start and end times",
    tool?.status === "done" && tool.progress === undefined && Boolean(tool.startedAt && tool.endedAt) && Boolean(start.startedAt) && Boolean(result.endedAt),
    tool,
  );

  const run = JSON.parse(readFileSync(stubLog, "utf8").trim().split("\n").at(-1)!) as { system: string; agents: Record<string, unknown>; tools: string[]; mcpEnv: Record<string, string> };
  check("the lead's Claude Code prompt names the new tools", ["`python`", "`channels`", "`issues`", "`update_plan`", "`set_session_name`", "`documents`"].every((t) => run.system.includes(t)), run.system.slice(-1200));
  check("the prompt carries no LifeOS content", !/LifeOS|Bolt|TELOS/.test(run.system));
  check("Claude Code gets the roster as subagents", ["critic", "planner"].every((id) => id in run.agents), Object.keys(run.agents));
  check(
    "the tool server's environment holds only Kestrel's own four settings, no credential",
    isDeepStrictEqual(Object.keys(run.mcpEnv).sort(), ["KESTREL_API", "KESTREL_CHAT_ID", "KESTREL_HOME", "KESTREL_WORKSPACE"]) && !/token|key|secret|oauth/i.test(JSON.stringify(run.mcpEnv)),
    run.mcpEnv,
  );
}

const planArgs = JSON.stringify({ plan: [{ step: "Read the notes", status: "completed" }, { step: "Run the numbers", status: "in_progress" }, { step: "Report back", status: "pending" }] });
{
  await http("POST", url(`/api/chats/${cc.id}/messages`), {
    prompt: [
      `#cc-tool update_plan ${planArgs}`,
      `#cc-tool set_session_name ${JSON.stringify({ title: "Claude harness check" })}`,
      `#cc-tool channels ${JSON.stringify({ action: "post", channel: "general", body: "Posted from Claude Code" })}`,
      `#cc-tool issues ${JSON.stringify({ action: "create", title: "Filed from Claude Code" })}`,
      "Plan is up.",
    ].join("\n"),
  });
  await until(() => getChat(cc.id), (c) => !c.running && c.messages.at(-1)?.text === "Plan is up.");
  const chat = await getChat(cc.id);
  const tools = chat.messages.at(-1)?.tools ?? [];
  check(
    "update_plan, set_session_name, channels and issues reach the chat under their pi names, done",
    isDeepStrictEqual(tools.map((t) => `${t.name}:${t.status}`), ["update_plan:done", "set_session_name:done", "channels:done", "issues:done"]),
    tools.map((t) => `${t.name}:${t.status}`),
  );
  check("the plan's checklist is in the stored call, and the title changed mid-run and survived the run's save", Array.isArray(tools[0]?.input?.plan) && chat.title === "Claude harness check", chat.title);
}

{
  const stream = await openStream(url(`/api/chats/${cc.id}/stream`));
  await http("POST", url(`/api/chats/${cc.id}/messages`), { prompt: "#cc-agent critic 2 Review the pilot plan\nCritic says it looks fine." });
  const task = await stream.next((e): e is Extract<StreamEvent, { type: "tool_start" }> => e.type === "tool_start" && e.name === "Task", 20_000);
  const live = (await getChat(cc.id)).running ? await http<{ chat: ChatSession }>("GET", url(`/api/chats/${cc.id}`)) : null;
  await stream.next((e) => e.type === "run_end", 20_000);
  stream.close();
  const tools = (await lastReply(cc.id)).tools ?? [];
  const call = tools.find((t) => t.id === task.id);
  const nested = tools.find((t) => t.parentToolUseId === task.id);
  check("a Task call to a roster subagent streams with its start time", Boolean(task.startedAt) && live !== null);
  check(
    "and is stored with the subagent, its nested steps and its report",
    call?.input?.subagent_type === "critic" && call.status === "done" && /AGENT-REPORT-critic/.test(call.result ?? "") && nested?.name === "Read" && Boolean(call.endedAt),
    { call, nested },
  );
}

{
  const stream = await openStream(url(`/api/chats/${cc.id}/stream`));
  await http("POST", url(`/api/chats/${cc.id}/messages`), { prompt: `#cc-tool python ${JSON.stringify({ code: "import time\nstage2 = 'started'\ntime.sleep(20)\nstage2 = 'finished'", timeout: 60 })}` });
  await stream.next((e) => e.type === "tool_start" && e.name === "python", 20_000);
  await sleep(2000);
  await http("POST", url(`/api/chats/${cc.id}/abort`), {});
  const end = await stream.next((e): e is Extract<StreamEvent, { type: "run_end" }> => e.type === "run_end", 20_000);
  stream.close();
  const probe = await mcp(cc.id);
  const t0 = Date.now();
  const after = await probe.call("python", { code: "print(stage2)", timeout: 10 });
  const took = Date.now() - t0;
  await probe.client.close();
  check("stopping a Claude Code run stops its running cell, and the kernel keeps what the cell set", end.aborted === true && /\nstarted\n$/.test(after.text) && took < 8000, { end, after, took });
}

// ---------- Part C: the chat in headless Chromium ----------

if (typeof playwright === "string") {
  console.log(`SKIP browser part: ${playwright}. Parts A and B were checked.`);
} else {
  mkdirSync(SHOTS, { recursive: true });
  const browser = await playwright.chromium.launch({ executablePath: playwright.executablePath });
  try {
    const page: Pw = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    const errors: string[] = [];
    page.on("console", (m: Pw) => m.type() === "error" && errors.push(m.text()));
    page.on("pageerror", (e: Error) => errors.push(e.message));
    const visible = async (locator: Pw, timeout = 20_000) => locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
    const textOf = async (locator: Pw) => ((await locator.count()) ? ((await locator.first().innerText()) as string) : "");

    await page.goto(`${stack.api}/`);
    await page.getByText("Claude harness check", { exact: true }).first().click();
    check("the Claude Code chat shows python as Ran code", await visible(page.getByText("Ran code").first()));
    check("update_plan renders as the plan checklist", (await visible(page.getByText("1 of 3 done").first())) && (await visible(page.getByText("Run the numbers").first())));
    check("channels and issues read as one-line rows", (await visible(page.getByText("Posted in #general").first())) && (await visible(page.getByText(/^Filed KES-\d+$/).first())));
    check("the earlier Task call reads as a dispatch row", await visible(page.locator("[data-dispatch]").getByText("Asked Critic")));
    await page.getByText("1 of 3 done").first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, "u13-tool-rows.png") });

    await http("POST", url(`/api/chats/${cc.id}/messages`), { prompt: `#cc-tool python ${JSON.stringify({ code: "import time\nfor i in range(8):\n    print('live', i)\n    time.sleep(0.5)", timeout: 30 })}\nCounted.` });
    check("a running cell's output shows live under its row", await visible(page.locator("[data-live-output]", { hasText: "live 1" })));
    await page.locator("[data-live-output]").first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, "u13-python-live.png") });
    await until(() => getChat(cc.id), (c) => !c.running, 20_000);

    await http("POST", url(`/api/chats/${cc.id}/messages`), { prompt: "#cc-agent critic 6 Review the pilot plan\nCritic is happy with it." });
    const row = page.locator("[data-dispatch]").last();
    check("a running Task call shows a live dispatch row: Asking Critic", (await visible(row.getByText("Asking Critic"))) && (await visible(row.locator('[role="img"][aria-label="Critic"]'))));
    check("while the lead waits, the waiting row names Critic", await visible(page.locator("[data-waiting-row]", { hasText: "Waiting on Critic" })));
    await row.locator("button").first().click();
    const sub = row.locator('[data-run-row="critic"]');
    await sleep(2200);
    check("the sub-row shows Critic, the brief and Working with a ticking time, and no Chat button", /Critic[\s\S]*Review the pilot plan[\s\S]*Working\s*· [1-9]\d*s/.test(await textOf(sub)) && (await sub.getByText("Chat").count()) === 0, await textOf(sub));
    await page.screenshot({ path: join(SHOTS, "u13-dispatch-running.png") });
    await until(() => getChat(cc.id), (c) => !c.running, 20_000);
    check("once the subagent reports, the row reads Asked Critic, Finished with its time", (await visible(row.getByText("Asked Critic"))) && /Finished\s*· \d+s/.test(await textOf(sub)), await textOf(sub));
    await sub.locator("button[aria-expanded]").click();
    check("opening the sub-row shows the subagent's steps and its report", (await visible(sub.locator("[data-run-output]", { hasText: "AGENT-REPORT-critic" }))) && (await visible(sub.getByText("Read").first())), await textOf(sub));
    await page.screenshot({ path: join(SHOTS, "u13-claude-chat.png"), fullPage: true });
    check("no console errors", errors.length === 0, errors);
  } finally {
    await browser.close();
  }
}

check("no credential-looking value in any process log", !/sk-ant|oauth_token|refresh_token|CLAUDE_CODE_OAUTH/i.test(childLogs()));
await finish();
