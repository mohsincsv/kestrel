// U19: every agent drawn with its face, and .kestrel/ kept out of the project's git. Over HTTP with temp git repos:
// adding a workspace writes one `.kestrel/` line to the repo's private exclude file and opening it again adds none, an
// attachment upload leaves `git status` clean, a repo that already ignores `.kestrel/` is left alone, a plain folder
// gets no `.git`, a linked worktree writes the common dir's exclude, a workspace in a subfolder works, and an existing
// record gets the entry on the next start. In headless Chromium against the production build: every agent avatar in the
// sidebar, a channel post, a thread, the @mention list, the agent page, issues, a dispatch row, a tab, a run page and
// the swarm monitor is a face, no letter tile or ✦ mark stands for an agent, the transcript face works while streaming, no element
// id repeats, a face still paints when an earlier copy of the same agent is hidden, and no console errors. Last, it
// measures the main thread over 5 idle seconds with ~150 faces in one channel against the same page with letter tiles.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Channel, ChatSession, ConversationMessage, MessageAttachment, Workspace } from "../../shared/types.js";
import { check, finish, http, loadPlaywright, makeWorkspace, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U19_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u19-screens");
const RUNS = Number(process.env.U19_CPU_RUNS || 5);

const playwright = process.env.U19_SKIP_BROWSER === "1" ? "skipped by U19_SKIP_BROWSER=1" : await loadPlaywright();
if (typeof playwright !== "string" && process.env.U19_SKIP_BUILD !== "1") {
  const build = spawnSync(join(ROOT, "node_modules", ".bin", "vite"), ["build", "--logLevel", "error"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error("vite build failed");
}

Object.assign(process.env, { KESTREL_DISPATCH_INTERVAL_MS: "100" });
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

const scratch = mkdtempSync(join(tmpdir(), "kestrel-u19-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=u19", "-c", "user.email=u19@example.invalid", ...args], { cwd, encoding: "utf8" });
function repo(name: string): string {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  return dir;
}
const excludeOf = (dir: string) => resolve(dir, git(dir, "rev-parse", "--git-path", "info/exclude").stdout.trim());
const readOr = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const entries = (file: string) => readOr(file).split("\n").filter((l) => l === ".kestrel/").length;
const addWorkspace = (path: string) => http<{ workspace: Workspace; error?: string }>("POST", url("/api/workspaces"), { path });
async function upload(workspaceId: string, name: string, bytes: string): Promise<{ status: number; attachment?: MessageAttachment }> {
  const res = await fetch(url(`/api/workspaces/${workspaceId}/attachments?name=${encodeURIComponent(name)}`), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(Buffer.from(bytes)) });
  return { status: res.status, ...((await res.json()) as object) };
}

{
  const a = repo("project");
  writeFileSync(join(a, "README.md"), "# project\n");
  const first = await addWorkspace(a);
  check("adding a git workspace writes one .kestrel/ line to the repo's private exclude file", first.status === 201 && entries(excludeOf(a)) === 1, readOr(excludeOf(a)));
  await http("GET", url(`/api/workspaces/${first.body.workspace.id}/tree`));
  await http("GET", url("/api/workspaces"));
  const again = await addWorkspace(a);
  check("opening, listing and adding it again leave that one line", entries(excludeOf(a)) === 1, readOr(excludeOf(a)));
  check("the project's .gitignore is left alone: none is created", !existsSync(join(a, ".gitignore")));
  const saved = await upload(again.body.workspace.id, "scores.csv", "id,score\n1,0.9\n");
  const status = git(a, "status", "--porcelain", "--untracked-files=all").stdout;
  const ignored = git(a, "status", "--porcelain", "--ignored").stdout;
  check(
    "after an attachment upload git status lists nothing under .kestrel/, and git sees the folder as ignored",
    saved.status === 201 && existsSync(join(a, saved.attachment?.path ?? "missing")) && !status.includes(".kestrel") && ignored.includes("!! .kestrel/"),
    { status, ignored, saved },
  );
}

{
  const b = repo("ignores-it");
  writeFileSync(join(b, ".gitignore"), "node_modules/\n.kestrel/\n");
  const before = readOr(excludeOf(b));
  const res = await addWorkspace(b);
  check(
    "a repo whose .gitignore already ignores .kestrel/ gets no exclude change, and its .gitignore stays as it was",
    res.status === 201 && readOr(excludeOf(b)) === before && readFileSync(join(b, ".gitignore"), "utf8") === "node_modules/\n.kestrel/\n",
    readOr(excludeOf(b)),
  );
}

{
  const plain = join(scratch, "plain-folder");
  mkdirSync(plain);
  const res = await addWorkspace(plain);
  check("a plain folder is added and gets no .git", res.status === 201 && !existsSync(join(plain, ".git")), res.body);
}

{
  const main = repo("main-checkout");
  git(main, "commit", "-q", "--allow-empty", "-m", "start");
  const linked = join(scratch, "linked-worktree");
  git(main, "worktree", "add", "-q", linked);
  const res = await addWorkspace(linked);
  check(
    "a linked worktree writes the common dir's exclude, which git uses for that worktree",
    res.status === 201 && statSync(join(linked, ".git")).isFile() && entries(join(main, ".git", "info", "exclude")) === 1 && git(linked, "check-ignore", "-q", ".kestrel/x").status === 0,
    readOr(join(main, ".git", "info", "exclude")),
  );
}

{
  const parent = repo("monorepo");
  const sub = join(parent, "packages", "app");
  mkdirSync(sub, { recursive: true });
  rmSync(join(parent, ".git", "info"), { recursive: true, force: true });
  const res = await addWorkspace(sub);
  const saved = await upload(res.body.workspace.id, "brief.md", "# Brief\n");
  const status = git(parent, "status", "--porcelain", "--untracked-files=all").stdout;
  check(
    "a workspace in a repo's subfolder writes the repo's exclude, creating info/, and its uploads stay out of git status",
    res.status === 201 && entries(join(parent, ".git", "info", "exclude")) === 1 && saved.status === 201 && !status.includes(".kestrel"),
    { status, exclude: readOr(join(parent, ".git", "info", "exclude")) },
  );
}

{
  const older = repo("older-record");
  await addWorkspace(older);
  writeFileSync(excludeOf(older), "*.log");
  await stack.restartApi();
  await http("GET", url("/api/workspaces"));
  check(
    "an existing workspace record without the entry gets it on the next start, after a line with no trailing newline",
    readOr(excludeOf(older)) === "*.log\n# Kestrel's own files (attachments, pages, triggers)\n.kestrel/\n",
    readOr(excludeOf(older)),
  );
}

for (const w of (await http<{ workspaces: Workspace[] }>("GET", url("/api/workspaces"))).body.workspaces) await http("DELETE", url(`/api/workspaces/${w.id}`));

if (typeof playwright === "string") {
  console.log(`SKIP browser part: ${playwright}. Only the HTTP half was checked.`);
} else {
  mkdirSync(SHOTS, { recursive: true });
  type Pw = any;
  const ws = (await addWorkspace(makeWorkspace({ "notes.txt": "beta\nalpha\n" }))).body.workspace;
  const crew = (await http<{ lead: { id: string; name: string }; specialists: Array<{ id: string; name: string }> }>("GET", url("/api/crew"))).body;
  const members = [crew.lead, ...crew.specialists];
  const names = members.map((m) => m.name);
  const crowd = (await http<{ channel: Channel }>("POST", url(`/api/workspaces/${ws.id}/channels`), { name: "crowd", purpose: "Faces", members: [] })).body.channel;
  const postAs = (actorId: string, body: string, parentId?: string) =>
    http<{ message: ConversationMessage }>("POST", url(`/api/channels/${crowd.id}/messages`), { actorKind: "agent", actorId, body, parentId });
  for (let i = 0; i < 48; i++) await postAs(members[i % members.length].id, `Post ${i + 1}: a note on the pilot.`);
  const root = (await postAs("critic", "A thread with the whole crew")).body.message;
  for (let i = 0; i < 100; i++) await postAs(members[i % members.length].id, `Reply ${i + 1}`, root.id);
  await http("POST", url(`/api/channels/${crowd.id}/messages`), { body: "Thanks, all." });
  await http("POST", url(`/api/workspaces/${ws.id}/issues`), { title: "Measure the noise floor", assigneeId: "engineer" });
  check("the crowd channel has no members, so its agent posts wake nobody", crowd.memberIds.length === 0, crowd);

  const getChat = async (id: string) => (await http<{ chat: ChatSession & { running: boolean } }>("GET", url(`/api/chats/${id}`))).body.chat;
  async function idle(chatId: string, timeoutMs = 30_000): Promise<void> {
    let quiet = 0;
    await until(async () => ((await getChat(chatId)).running ? (quiet = 0) : ++quiet), (n) => n >= 5, timeoutMs);
  }

  const browser = await playwright.chromium.launch({ executablePath: playwright.executablePath });
  const context: Pw = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page: Pw = await context.newPage();
  const errors: string[] = [];
  page.on("console", (m: Pw) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e: Error) => errors.push(e.message));
  try {
    const visible = async (locator: Pw, timeout = 20_000) => locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
    const shot = (name: string) => page.screenshot({ path: join(SHOTS, name) });
    const known = new Set<string>();
    const listChats = async () => (await http<{ chats: Array<{ id: string }> }>("GET", url(`/api/workspaces/${ws.id}/chats`))).body.chats;
    async function openNewChat(): Promise<string> {
      for (const c of await listChats()) known.add(c.id);
      await page.getByRole("button", { name: "New chat" }).first().click();
      const chats = await until(listChats, (cs) => cs.some((c) => !known.has(c.id)));
      const id = chats.find((c) => !known.has(c.id))!.id;
      known.add(id);
      await page.locator(`[data-chat="${id}"] textarea`).waitFor({ state: "visible" });
      return id;
    }
    async function say(chatId: string, text: string): Promise<void> {
      const before = (await getChat(chatId)).messages.length;
      const box = page.locator(`[data-chat="${chatId}"] textarea`).first();
      await box.fill(text);
      await box.press("Enter");
      await until(async () => (await getChat(chatId)).messages.length, (n) => n > before);
    }

    /** Every agent avatar under `scope` (a role=img naming a crew member): how many are faces, and any that are not. */
    const audit = (scope: string): Promise<{ faces: number; others: string[] }> =>
      page.evaluate(
        ([sel, crewNames]: [string, string[]]) => {
          const imgs = [...document.querySelectorAll(sel)].flatMap((r) => [...r.querySelectorAll('[role="img"]')]);
          const agents = imgs.filter((el) => crewNames.includes(el.getAttribute("aria-label") ?? ""));
          return { faces: agents.filter((el) => el.hasAttribute("data-agent-face")).length, others: agents.filter((el) => !el.hasAttribute("data-agent-face")).map((el) => el.outerHTML.slice(0, 160)) };
        },
        [scope, names],
      );
    const leftovers = { tiles: new Set<string>(), marks: 0, dupIds: new Set<string>() };
    const sweep = async (where: string) => {
      const found: { tiles: string[]; marks: number; dupIds: string[] } = await page.evaluate(() => {
        const counts = new Map<string, number>();
        for (const el of document.querySelectorAll("[id]")) counts.set(el.id, (counts.get(el.id) ?? 0) + 1);
        return {
          tiles: [...document.querySelectorAll('[role="img"]')].filter((el) => !el.querySelector("svg") && (el.textContent ?? "").trim().length === 1).map((el) => el.outerHTML.slice(0, 160)),
          marks: [...document.querySelectorAll('path[d^="M3 19.5c5.2"]')].filter((p) => !(p as SVGPathElement).ownerSVGElement?.classList.contains("h-[15px]")).length,
          dupIds: [...counts].filter(([, n]) => n > 1).map(([id, n]) => `${id} x${n}`),
        };
      });
      for (const t of found.tiles) leftovers.tiles.add(`${where}: ${t}`);
      for (const d of found.dupIds) leftovers.dupIds.add(`${where}: ${d}`);
      leftovers.marks += found.marks;
    };
    const allFaces = (r: { faces: number; others: string[] }, n: number) => r.faces >= n && r.others.length === 0;

    await page.goto(`${stack.api}/`);
    const profiles = 'button[aria-label^="Open "][aria-label$=" profile"]';
    await visible(page.locator(profiles));
    const sidebar = await audit(profiles);
    check("every agent the sidebar lists (four at a time) is a face", sidebar.faces === (await page.locator(profiles).count()) && allFaces(sidebar, 4), sidebar);
    await sweep("sidebar");

    await page.locator('[data-channel-row="crowd"] button').first().click();
    const posts = page.locator("[data-message-id]");
    await until(async () => posts.count(), (n) => n >= 50);
    const channel = await audit("[data-message-id]");
    check("every agent post in a channel shows its face", allFaces(channel, 48), { faces: channel.faces, others: channel.others.slice(0, 3) });
    const owner = page.locator('[data-message-id] [role="img"][aria-label="You"]');
    check("the owner's post keeps the person icon, not a face", (await owner.count()) >= 1 && (await owner.first().getAttribute("data-agent-face")) === null);
    await page.locator(`[data-message-id="${root.id}"] [data-thread-summary]`).click();
    const panel = page.locator('aside[aria-label="Thread in #crowd"]');
    await until(async () => panel.locator("[data-message-id]").count(), (n) => n >= 101);
    const thread = await audit('aside[aria-label="Thread in #crowd"]');
    check("a thread's replies and its participants show faces", allFaces(thread, 101), { faces: thread.faces, others: thread.others.slice(0, 3) });
    await page.mouse.move(2, 2);
    await sleep(400);
    await shot("u19-channel.png");
    await sweep("channel");

    const box = page.getByRole("textbox", { name: "Brief the crew in #crowd…" });
    await box.click();
    await box.pressSequentially("@");
    const mentions = page.locator('[role="listbox"][aria-label="Address a crew member"]');
    await visible(mentions);
    const mention = await audit('[role="listbox"][aria-label="Address a crew member"]');
    check("the @mention list shows each agent's face", allFaces(mention, members.length), mention);
    await shot("u19-mentions.png");
    await sweep("mentions");
    await box.press("Backspace");

    await page.evaluate(() => document.getAnimations().forEach((a) => a.pause()));
    const later = page.locator('[data-message-id] [data-agent-face="critic"]').last();
    await later.scrollIntoViewIfNeeded();
    await page.mouse.move(2, 2);
    await sleep(300);
    const clip = await later.boundingBox();
    const paint = () => page.screenshot({ clip });
    const base: Buffer = await paint();
    const firstIsSidebar = await page.evaluate(() => Boolean(document.querySelector('[data-agent-face="critic"]')?.closest('button[aria-label="Open Critic profile"]')));
    await page.evaluate(() => ((document.querySelector('[data-agent-face="critic"]') as HTMLElement).style.display = "none"));
    const hidden: Buffer = await paint();
    await page.evaluate(() => {
      const faces = [...document.querySelectorAll('[data-message-id] [data-agent-face="critic"]')];
      const first = document.querySelector('[data-agent-face="critic"] linearGradient')!.id;
      const grad = faces.at(-1)!.querySelector("linearGradient")!;
      grad.dataset.realId = grad.id;
      grad.id = first;
      faces.at(-1)!.querySelector("path")!.setAttribute("fill", `url(#${first})`);
    });
    const shared: Buffer = await paint();
    await page.evaluate(() => {
      const grad = [...document.querySelectorAll('[data-message-id] [data-agent-face="critic"]')].at(-1)!.querySelector("linearGradient")!;
      grad.id = grad.dataset.realId!;
      grad.closest("svg")!.querySelector("path")!.setAttribute("fill", `url(#${grad.id})`);
      (document.querySelector('[data-agent-face="critic"]') as HTMLElement).style.display = "";
    });
    check("a face still paints the same when the first copy of that agent (the sidebar's) is hidden", firstIsSidebar && hidden.equals(base));
    check("the check can see the old bug: sharing the hidden copy's gradient id blanks the later face", !shared.equals(base));
    await page.evaluate(() => document.getAnimations().forEach((a) => a.play()));

    await page.getByRole("button", { name: "Open Critic profile" }).click();
    await visible(page.locator('[data-agent-page="critic"]'));
    const profile = await audit('[data-agent-page="critic"]');
    check("the agent page shows the agent's face", allFaces(profile, 1), profile);
    await sweep("agent page");

    await page.getByRole("button", { name: "Issues", exact: true }).click();
    const issue = page.locator('[data-issue-key="KES-1"]');
    await visible(issue);
    const issueRow = await audit('[data-issue-key="KES-1"]');
    await page.getByRole("button", { name: "Assignee for the new issue" }).click();
    await visible(page.locator('[role="menu"]'));
    const assign = await audit('[role="menu"]');
    check("an issue's assignee and the assign menu show faces", allFaces(issueRow, 1) && allFaces(assign, members.length), { issueRow, assign });
    await shot("u19-issues.png");
    await sweep("issues");
    await page.keyboard.press("Escape");

    const chat = await openNewChat();
    await say(chat, "#u6b-bg");
    const dispatch = page.locator("[data-dispatch]").last();
    await visible(dispatch.getByText("Asking 2 agents"));
    await dispatch.locator("button").first().click();
    await visible(dispatch.locator('[data-run-row="analyst"]'));
    const row = await audit("[data-dispatch]");
    check("a dispatch row and its sub-rows show the agents' faces", allFaces(row, 4), row);
    await shot("u19-dispatch.png");
    await sweep("dispatch");

    await dispatch.locator('[data-run-row="analyst"]').getByRole("button", { name: "Chat" }).click();
    const runPage = page.locator("[data-run-page]");
    await visible(runPage.locator(".group\\/message"));
    const tab = await audit('[data-work-area] div[title="Analyst"]');
    const runFaces = await audit("[data-run-page]");
    const runFace = runPage.locator('.group\\/message [data-agent-face="analyst"]').first();
    const streamingState = await until(async () => runFace.getAttribute("data-state"), (s) => s === "working", 10_000);
    check("the run's tab and its page show Analyst's face, working while the reply streams", allFaces(tab, 1) && allFaces(runFaces, 2) && streamingState === "working", { tab, runFaces, streamingState });
    await shot("u19-run-page.png");
    await visible(runPage.locator('[data-run-status="completed"]'), 30_000);
    check("the run page's transcript face is ready once the reply is done", (await runFace.getAttribute("data-state")) === "ready");
    await sweep("run page");

    await page.locator("[data-work-area]").getByTitle((await getChat(chat)).title, { exact: true }).first().click();
    await idle(chat);
    await say(chat, "#u6b-task");
    await idle(chat);
    await page.getByRole("button", { name: "Swarm control" }).click();
    const task = page.locator('[data-swarm-control] [data-swarm-task="sort-notes"]');
    await visible(task, 30_000);
    const swarm = await audit('[data-swarm-control] [data-swarm-task="sort-notes"]');
    check("The swarm monitor's task row shows the agent's face", allFaces(swarm, 1), swarm);
    await sleep(400);
    await shot("u19-swarm-monitor.png");
    await sweep("swarm-monitor");
    await page.keyboard.press("Escape");

    const live = await openNewChat();
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as any).__workingRow = seen;
      new MutationObserver(() => {
        for (const f of document.querySelectorAll('[role="status"] [data-agent-face]')) seen.push(`${f.getAttribute("data-agent-face")}:${f.getAttribute("data-state")}`);
      }).observe(document.body, { childList: true, subtree: true });
    });
    await say(live, "#u3-hold keep going");
    const leadId = (await getChat(live)).agentId;
    const lead = page.locator(`[data-chat="${live}"] .group\\/message [data-agent-face="${leadId}"]`).last();
    const working = await until(async () => ((await lead.count()) ? lead.getAttribute("data-state") : null), (s) => s === "working", 15_000);
    const workingRow: string[] = await page.evaluate(() => (window as any).__workingRow);
    const bobbing = await lead.evaluate((f: HTMLElement) => f.firstElementChild!.getAnimations().length);
    check("the chat transcript shows the lead's face, working while the reply streams, and it bobs", working === "working" && bobbing === 1, { working, bobbing });
    check("the working row before the first words shows the lead's face, working", workingRow.includes(`${leadId}:working`), workingRow.slice(0, 5));
    await sleep(600);
    await shot("u19-transcript-working.png");
    await http("POST", url(`/api/chats/${live}/abort`));
    check("the transcript face is ready once the run stops", (await until(async () => lead.getAttribute("data-state"), (s) => s === "ready", 15_000)) === "ready");
    await sweep("transcript");

    check("no letter tile is left anywhere", leftovers.tiles.size === 0, [...leftovers.tiles].slice(0, 3));
    check("the ✦ mark appears only as the product logo, never for an agent", leftovers.marks === 0, leftovers.marks);
    check("no element id repeats on any page visited", leftovers.dupIds.size === 0, [...leftovers.dupIds].slice(0, 5));
    check("no console errors", errors.length === 0, errors);

    const faceAnimations = () => page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running" && ((a.effect as KeyframeEffect | null)?.target as Element | null)?.closest("[data-agent-face]")).length);
    const cdp: Pw = await context.newCDPSession(page);
    async function openCrowd(): Promise<number> {
      await page.reload();
      await page.locator('[data-channel-row="crowd"] button').first().click();
      if (!(await panel.count())) await page.locator(`[data-message-id="${root.id}"] [data-thread-summary]`).click();
      await until(async () => panel.locator("[data-message-id]").count(), (n) => n >= 101);
      await page.mouse.move(2, 2);
      return page.locator("[data-agent-face]").count();
    }
    const asTiles = () =>
      page.evaluate(() => {
        for (const face of document.querySelectorAll<HTMLElement>("[data-agent-face]")) {
          for (const a of face.getAnimations({ subtree: true })) a.cancel();
          (face.firstElementChild as HTMLElement).style.display = "none";
          face.classList.add("k-plate-soft", "items-center", "justify-center", "font-sans", "font-semibold", "text-foreground/75");
          face.style.borderRadius = "30%";
          face.style.fontSize = `${Math.max(9, Math.round(face.offsetWidth * 0.42))}px`;
          face.append((face.getAttribute("aria-label") ?? "").trim().charAt(0).toUpperCase() || "·");
        }
      });
    const asU18 = () =>
      page.evaluate(() => {
        for (const face of document.querySelectorAll<HTMLElement>("[data-agent-face]")) {
          const blink = face.getAnimations({ subtree: true })[0];
          const delay = Number(blink?.effect?.getTiming().delay ?? 0);
          for (const a of face.getAnimations({ subtree: true })) a.cancel();
          const eyes = face.lastElementChild?.lastElementChild?.querySelector("g");
          eyes?.classList.add("u18-eyes");
          eyes?.style.setProperty("animation-delay", `${delay}ms`);
        }
        const css = document.createElement("style");
        css.textContent =
          "@keyframes u18-blink { 0%, 93%, 100% { transform: scaleY(1) } 95% { transform: scaleY(0.12) } } .u18-eyes { transform-box: fill-box; transform-origin: center; animation: u18-blink 5.2s infinite }";
        document.head.append(css);
      });
    async function measure(arm: "faces" | "tiles" | "u18"): Promise<Record<string, number>> {
      const faces = await openCrowd();
      if (arm === "tiles") await asTiles();
      if (arm === "u18") await asU18();
      await sleep(1500);
      const state = await page.evaluate(() => ({
        inView: [...document.querySelectorAll("[data-agent-face]")].filter((f) => {
          const r = f.getBoundingClientRect();
          return r.width > 0 && r.bottom > 0 && r.top < innerHeight;
        }).length,
      }));
      const running = await faceAnimations();
      await cdp.send("Performance.enable");
      const read = async () => Object.fromEntries(((await cdp.send("Performance.getMetrics")).metrics as Array<{ name: string; value: number }>).map((m) => [m.name, m.value]));
      const a = await read();
      await sleep(5000);
      const b = await read();
      const perSecond = (k: string) => ((b[k] - a[k]) / (b.Timestamp - a.Timestamp)) * (k.endsWith("Count") ? 1 : 1000);
      return { faces, ...state, running, task: perSecond("TaskDuration"), cpu: perSecond("ThreadTime"), style: perSecond("RecalcStyleDuration"), layout: perSecond("LayoutDuration"), script: perSecond("ScriptDuration"), styleCount: perSecond("RecalcStyleCount") };
    }
    const blinking = await openCrowd();
    check("every face on the page blinks", (await faceAnimations()) === blinking, { faces: blinking, animations: await faceAnimations() });
    const kinds: string[] = await page.evaluate(() =>
      document
        .getAnimations()
        .filter((a) => ((a.effect as KeyframeEffect | null)?.target as Element | null)?.closest("[data-agent-face]"))
        .map((a) => `${a.constructor.name}:${(a.effect as KeyframeEffect).target instanceof HTMLElement ? "html" : "svg"}`),
    );
    check("faces animate with Web Animations on HTML boxes, never CSS animations or SVG elements (U18's main-thread cost)", kinds.length > 0 && kinds.every((k) => k === "Animation:html"), [...new Set(kinds)]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openCrowd();
    check("with reduced motion the faces keep still", (await faceAnimations()) === 0, await faceAnimations());
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const runs: Array<{ arm: string; values: Record<string, number> }> = [];
    for (let i = 0; i < RUNS; i++) for (const arm of ["faces", "tiles", "u18"] as const) runs.push({ arm, values: await measure(arm) });
    const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
    const sum = (arm: string) => {
      const rs = runs.filter((r) => r.arm === arm);
      const col = (k: string) => rs.map((r) => r.values[k]);
      return { task: median(col("task")), taskMin: Math.min(...col("task")), taskMax: Math.max(...col("task")), cpu: median(col("cpu")), style: median(col("style")), styleCount: median(col("styleCount")), faces: rs[0].values.faces, inView: rs[0].values.inView, running: median(col("running")) };
    };
    const cpuOf = (arm: string) => runs.filter((r) => r.arm === arm).map((r) => r.values.cpu);
    const [facesCpu, tilesCpu, u18Cpu] = [cpuOf("faces"), cpuOf("tiles"), cpuOf("u18")];
    const share = facesCpu.map((f, i) => (f - tilesCpu[i]) / (u18Cpu[i] - tilesCpu[i]));
    const faces = sum("faces");
    const tiles = sum("tiles");
    const u18 = sum("u18");
    const fmt = (x: number) => x.toFixed(1);
    console.log(`CPU over 5 idle s, ${RUNS} alternating runs per arm, main-thread ms per second (median, range):`);
    for (const [arm, s] of [["faces", faces], ["tiles", tiles], ["u18", u18]] as const) {
      console.log(`  ${arm}: ${s.faces} avatars (${s.inView} in view), ${s.running} face animations running; TaskDuration ${fmt(s.task)} (${fmt(s.taskMin)}-${fmt(s.taskMax)}), ThreadTime ${fmt(s.cpu)}, RecalcStyleDuration ${fmt(s.style)}, style recalcs ${fmt(s.styleCount)}/s`);
    }
    for (const { arm, values: v } of runs) console.log(`  run ${arm}: task ${fmt(v.task)} cpu ${fmt(v.cpu)} style ${fmt(v.style)} layout ${fmt(v.layout)} script ${fmt(v.script)} recalcs ${fmt(v.styleCount)}/s`);
    console.log(`  faces' extra CPU as a share of U18's, per round: ${share.map((x) => x.toFixed(2)).join(", ")}`);
    check("the crowd channel puts about 150 agent faces on the page", faces.faces >= 150, faces);
    // Each round measures faces, letter tiles and U18's staggered CSS blink back to back, and the gate compares main-thread
    // CPU within a round, because wall time on this shared machine swings with its load: on 2026-11-24, while it swapped,
    // the tiles arm alone ranged from 3 to 122 ms/s and an absolute 20 ms/s gate failed on unchanged code.
    check("U18's blink adds over 10 ms/s of main-thread CPU to this page, so the comparison below can fail", median(u18Cpu) - median(tilesCpu) > 10, { u18: median(u18Cpu), tiles: median(tilesCpu) });
    check("faces add under half the main-thread CPU U18's blink adds over letter tiles (median of the rounds)", median(share) < 0.5, share);
  } catch (err) {
    await page.screenshot({ path: join(SHOTS, "u19-failure.png") }).catch(() => {});
    console.log(`console errors so far: ${JSON.stringify(errors).slice(0, 1500)}`);
    throw err;
  } finally {
    await browser.close();
  }
}

await finish();
