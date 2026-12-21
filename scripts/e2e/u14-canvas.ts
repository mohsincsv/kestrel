// U14: the document canvas. First the server half over HTTP and WebSockets: documents listed, created, read and saved
// with a conflict check; a collaboration room on /collab reached through kestrel-api, refusing bad rooms and foreign
// pages; the hub telling a room when its file changes on disk; and the lead's `documents` tool, driven by the fake
// model, writing and patching a document whose room is open. Then headless Chromium against the production build:
// a document created, edited and saved from the sidebar, reopened with its content, the core blocks, KaTeX and Mermaid
// drawn, two pages editing one document live, and the lead's write landing in an open page.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { WebSocket as WsClient } from "ws";
import * as Y from "yjs";
import { type DocFile, type DocSummary, docRoom, type RoomMessage } from "../../shared/docs.js";
import type { ChatSession, StreamEvent, Workspace } from "../../shared/types.js";
import { check, finish, http, loadPlaywright, makeWorkspace, openStream, PORTS, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U14_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u14-screens");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Typing at 15 ms a key. With zero-delay input, Slate's selectors in Plate 53 can loop React right after a line becomes a list; no person types that fast. */
const HUMAN = { delay: 15 };

async function until<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(100);
    value = await read();
  }
  return value;
}

const playwright = process.env.U14_SKIP_BROWSER === "1" ? "skipped by U14_SKIP_BROWSER=1" : await loadPlaywright();
if (typeof playwright !== "string" && process.env.U14_SKIP_BUILD !== "1") {
  const build = spawnSync(join(ROOT, "node_modules", ".bin", "vite"), ["build", "--logLevel", "error"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error("vite build failed");
}

// Every save answers 400 ms late, after the hub's 250 ms poll has already reported it to the room. A page that took
// its own save's echo for someone else's write merged its older text into the newer one; this keeps that covered.
process.env.KESTREL_DOC_SAVE_DELAY_MS ??= "400";
const stack = await startStack();
const url = (path: string) => `${stack.api}${path}`;
const wsUrl = `ws://127.0.0.1:${PORTS.api}/collab`;

const PLAN = "# Plan\n\nFirst line.\n";
const root = makeWorkspace({
  "notes/plan.md": PLAN,
  "README.md": "# Readme\n\nAbout this folder.\n",
  "notes/data.csv": "a,b\n",
  ".kestrel/agents/main/triggers/daily/TRIGGER.md": "---\nname: daily\n---\n",
  "node_modules/pkg/README.md": "# Not a document\n",
});
const ws = (await http<{ workspace: Workspace }>("POST", url("/api/workspaces"), { path: root })).body.workspace;
check("a workspace is created for the check", Boolean(ws?.id), ws);
const docsUrl = url(`/api/workspaces/${ws.id}/docs`);
const listDocs = async () => (await http<{ docs: DocSummary[] }>("GET", docsUrl)).body.docs;
const readDoc = async (path: string) => (await http<{ doc: DocFile }>("GET", `${docsUrl}/file?path=${encodeURIComponent(path)}`)).body.doc;

/** A Node client in a document's room, recording its stateless messages. */
function joinRoom(path: string, workspaceId = ws.id) {
  const messages: RoomMessage[] = [];
  const provider = new HocuspocusProvider({ url: wsUrl, name: docRoom(workspaceId, path), document: new Y.Doc() });
  provider.on("stateless", ({ payload }: { payload: string }) => messages.push(JSON.parse(payload) as RoomMessage));
  const synced = new Promise<boolean>((done) => {
    const timer = setTimeout(() => done(false), 5000);
    provider.on("synced", () => (clearTimeout(timer), done(true)));
  });
  return { provider, messages, synced };
}

// 1. Documents over HTTP.
{
  const docs = await listDocs();
  const paths = docs.map((d) => d.path).sort();
  check("the list holds every Markdown file and nothing else", JSON.stringify(paths) === JSON.stringify(["README.md", "notes/plan.md"]), paths);
  check("each document's title comes from its # line", docs.find((d) => d.path === "notes/plan.md")?.title === "Plan", docs);

  const created = (await http<{ doc: DocFile }>("POST", docsUrl, { title: "Weekly review" })).body.doc;
  check("a new document goes to .kestrel/pages/ under its title, starting with its # line", created?.path === ".kestrel/pages/weekly-review.md" && created.content === "# Weekly review\n\n", created);
  const again = (await http<{ doc: DocFile }>("POST", docsUrl, { title: "Weekly review" })).body.doc;
  check("a second document with the same title gets a numbered name", again?.path === ".kestrel/pages/weekly-review-2.md", again);
  check("documents under .kestrel/pages/ are listed, newest first", (await listDocs())[0]?.path.startsWith(".kestrel/pages/weekly-review"), await listDocs());

  const plan = await readDoc("notes/plan.md");
  check("a document reads back with its content and a hash", plan.content === PLAN && /^[0-9a-f]{16}$/.test(plan.hash), plan);
  const saved = await http<{ doc: DocFile }>("PUT", `${docsUrl}/file`, { path: "notes/plan.md", content: `${PLAN}\nSecond line.\n`, ifHash: plan.hash });
  check("a save from the current hash goes through and returns the new hash", saved.status === 200 && saved.body.doc.hash !== plan.hash && readFileSync(join(root, "notes/plan.md"), "utf8").endsWith("Second line.\n"), saved);
  const stale = await http<{ conflict: DocFile }>("PUT", `${docsUrl}/file`, { path: "notes/plan.md", content: "# Lost\n", ifHash: plan.hash });
  check("a save from a stale hash is refused with 409 and the file as it is now", stale.status === 409 && stale.body.conflict?.content.endsWith("Second line.\n"), stale);
  const escape = await http("PUT", `${docsUrl}/file`, { path: "../outside.md", content: "x" });
  const notMd = await http("GET", `${docsUrl}/file?path=notes/data.csv`);
  check("paths that leave the workspace or are not Markdown are refused with 400", escape.status === 400 && notMd.status === 400, { escape, notMd });
  writeFileSync(join(root, "notes/plan.md"), PLAN);
}

// 2. The collaboration room through kestrel-api.
{
  const room = joinRoom("notes/plan.md");
  check("a client joins a document's room on /collab through kestrel-api and syncs", await room.synced);

  const bad = joinRoom("../escape.md");
  const missing = joinRoom("notes/plan.md", "no-such-workspace");
  check("rooms for a path outside the workspace or an unknown workspace never sync", !(await bad.synced) && !(await missing.synced));
  bad.provider.destroy();
  missing.provider.destroy();

  const foreign = await new Promise<number>((done) => {
    const sock = new WsClient(wsUrl, { headers: { Origin: "https://example.com" } });
    sock.on("unexpected-response", (_req, res) => done(res.statusCode ?? 0));
    sock.on("open", () => (sock.close(), done(101)));
    sock.on("error", () => done(-1));
  });
  check("a socket from another site's page is refused with 403", foreign === 403, foreign);

  writeFileSync(join(root, "notes/plan.md"), `${PLAN}\nWritten by another program.\n`);
  const disk = await until(() => room.messages.find((m) => m.type === "disk"), Boolean, 5000);
  const now = await readDoc("notes/plan.md");
  check("the hub tells the room when its file changes on disk, with the new hash", disk?.type === "disk" && disk.hash === now.hash, { disk, now: now.hash });

  // 3. The lead's documents tool, with the room still open.
  const chat = (await http<{ chat: ChatSession }>("POST", url(`/api/workspaces/${ws.id}/chats`), {})).body.chat.id;
  const tap = await openStream(url(`/api/chats/${chat}/stream`));
  const ask = async (args: unknown) => {
    await http("POST", url(`/api/chats/${chat}/messages`), { prompt: `#u14-doc ${JSON.stringify(args)}` });
    const result = (await tap.next((e) => e.type === "tool_result", 30_000)) as Extract<StreamEvent, { type: "tool_result" }>;
    await tap.next((e) => e.type === "run_end", 30_000);
    return result;
  };
  const listed = await ask({ action: "list" });
  check("documents list names each document with its title and path", /Plan \(`notes\/plan\.md`/.test(listed.output) && /Weekly review/.test(listed.output), listed.output);

  const before = room.messages.length;
  const wrote = await ask({ action: "write", path: "notes/plan.md", content: "# Plan\n\nFirst line.\n\nThe lead added this.\n" });
  check("documents write saves the file and says the owner has it open", !wrote.isError && /The owner has it open/.test(wrote.output) && readFileSync(join(root, "notes/plan.md"), "utf8").includes("The lead added this."), wrote.output);
  const after = await until(() => room.messages.slice(before), (ms) => ms.some((m) => m.type === "activity") && ms.some((m) => m.type === "disk"), 5000);
  const activity = after.find((m) => m.type === "activity");
  check("the room hears the lead's edit as an activity and the new file as a disk change", activity?.type === "activity" && activity.actor.id === "main" && activity.action === "edited" && after.some((m) => m.type === "disk"), after);

  const patched = await ask({ action: "patch", path: "notes/plan.md", edits: [{ find: "First line.", replace: "First line, patched." }] });
  check("documents patch replaces exact text once", !patched.isError && readFileSync(join(root, "notes/plan.md"), "utf8").includes("First line, patched."), patched.output);
  const missed = await ask({ action: "patch", path: "notes/plan.md", edits: [{ find: "Not in the file", replace: "x" }] });
  check("a patch whose text is not in the document fails with a reason", missed.isError && /is not in notes\/plan\.md/.test(missed.output), missed.output);
  const fresh = await ask({ action: "write", title: "Launch notes", content: "Ship on Friday.\n" });
  check("documents write without a path creates a document from its title", /\.kestrel\/pages\/launch-notes\.md/.test(fresh.output) && readFileSync(join(root, ".kestrel/pages/launch-notes.md"), "utf8") === "# Launch notes\n\nShip on Friday.\n", fresh.output);
  tap.close();
  room.provider.destroy();
}

if (typeof playwright === "string") {
  console.log(`SKIP browser part: ${playwright}. Only the server half was checked.`);
} else {
  mkdirSync(SHOTS, { recursive: true });
  type Pw = any;
  const browser = await playwright.chromium.launch({ executablePath: playwright.executablePath });
  const errors: string[] = [];
  let phase = "start";
  const watch = (page: Pw, who: string) => {
    page.on("console", (m: Pw) => (m.type() === "error" || (m.type() === "warning" && /\[yjs\]/.test(m.text()))) && errors.push(`${who} (${phase}): ${m.text()}`));
    page.on("pageerror", (e: Error) => errors.push(`${who} (${phase}): ${e.message}`));
  };
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page: Pw = await context.newPage();
    watch(page, "page 1");
    const visible = async (locator: Pw, timeout = 15_000) => locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
    const shot = (p: Pw, name: string) => p.screenshot({ path: join(SHOTS, name) });
    const editorOf = (p: Pw) => p.locator("[data-doc-editor]");
    const slash = async (p: Pw, query: string) => {
      await p.keyboard.type("/", HUMAN);
      await p.locator("[data-slash-menu]").waitFor({ state: "visible", timeout: 5000 });
      await p.keyboard.type(query, HUMAN);
      await p.keyboard.press("Enter");
      await p.waitForFunction(() => document.activeElement?.hasAttribute("data-doc-editor"), null, { timeout: 5000 });
    };
    /** Puts the caret in the empty paragraph that always ends a document, once it exists. */
    const toEnd = async (p: Pw) => {
      const last = editorOf(p).locator(':scope > [data-slate-node="element"]').last();
      await last.locator('[data-slate-zero-width="n"]').waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
      await last.click();
      await p.keyboard.press("End");
    };

    await page.goto(`${stack.api}/`);
    const docsSection = page.locator("[data-doc-row]");
    check("the sidebar lists the workspace's documents by title", (await visible(page.locator('[data-doc-row="notes/plan.md"]', { hasText: "Plan" }))) && (await docsSection.count()) >= 4, await docsSection.allInnerTexts());

    phase = "create";
    // 1. Create a document from the sidebar, give it a title and body, and let it save.
    await page.getByRole("button", { name: "New notebook" }).click();
    const docPage = page.locator("[data-doc-page]");
    check("New notebook opens a new page as a work-area tab", (await visible(docPage)) && (await visible(page.locator("[data-work-area] [title='Untitled']"))));
    const created = (await docPage.first().getAttribute("data-doc-page")) as string;
    check("the new document lives under .kestrel/pages/", /^\.kestrel\/pages\/untitled(-\d+)?\.md$/.test(created), created);
    await visible(editorOf(page));
    const title = page.getByRole("textbox", { name: "Page title" });
    await title.fill("Field notes");
    await editorOf(page).click();
    await page.keyboard.type("## Findings", HUMAN);
    await page.keyboard.press("Enter");
    await page.keyboard.type("The error rate fell by half.", HUMAN);
    await page.keyboard.press("Enter");
    await page.keyboard.type("- first point", HUMAN);
    await page.keyboard.press("Enter");
    await page.keyboard.type("second point", HUMAN);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await slash(page, "quote");
    await page.keyboard.type("Measure twice.", HUMAN);
    await toEnd(page);
    await slash(page, "callout");
    await page.keyboard.type("Check the units.", HUMAN);
    await toEnd(page);
    await slash(page, "table");
    await page.keyboard.type("Metric", HUMAN);
    await page.keyboard.press("Tab");
    await page.keyboard.type("Value", HUMAN);
    await toEnd(page);
    await slash(page, "equation");
    await page.locator("[data-equation] [role=button]").last().click();
    await page.getByRole("textbox", { name: "TeX source" }).fill("e^{i\\pi} + 1 = 0");
    await page.keyboard.press("Enter");
    await toEnd(page);
    await slash(page, "diagram");
    await page.getByRole("textbox", { name: "Diagram source" }).fill("flowchart LR\n  A[Draft] --> B[Review]");
    await toEnd(page);
    await page.keyboard.type("```", HUMAN);
    await page.keyboard.press("Enter");
    await page.keyboard.type("print(42)", HUMAN);

    phase = "save";
    const file = join(root, created);
    const saved = await until(() => readFileSync(file, "utf8"), (t) => t.includes("```\nprint(42)") && t.includes("```mermaid"), 15_000);
    await shot(page, "u14-edited.png");
    const want = ["# Field notes", "## Findings", "The error rate fell by half.", "- first point", "- second point", "> Measure twice.", "<callout", "Check the units.", "| Metric", "Value", "$$", "e^{i\\pi} + 1 = 0", "```mermaid", "A[Draft] --> B[Review]", "```\nprint(42)\n```"];
    const missing = want.filter((w) => !saved.includes(w));
    check("the document saves itself as Markdown with every block", missing.length === 0, { missing, saved });
    check("no stray backticks are left from the ``` shortcut", !saved.includes("\\`"), saved.slice(-200));
    check("the page says Saved once the file is written", await visible(page.locator('[data-doc-status="saved"]')));
    check("the sidebar and the tab take the new title", (await visible(page.locator(`[data-doc-row="${created}"]`, { hasText: "Field notes" }))) && (await visible(page.locator("[data-work-area] [title='Field notes']"))));

    phase = "reopen";
    // 2. Reopen: the tab survives a reload and the blocks draw from the file.
    await page.reload();
    await page.locator("[data-work-area] [title='Field notes']").click();
    await visible(editorOf(page));
    const body = editorOf(page);
    check("after a reload the document reopens with its title and content", (await title.inputValue()) === "Field notes" && (await visible(body.locator("h2", { hasText: "Findings" }))) && (await visible(body.getByText("The error rate fell by half."))));
    check("the list draws as a bulleted list", await visible(body.locator("ul li", { hasText: "second point" })));
    check("the quote draws as a block quote", await visible(body.locator("blockquote", { hasText: "Measure twice." })));
    check("the code block draws in its frame", await visible(body.locator(".code-hl", { hasText: "print(42)" })));
    check("the callout and the table draw with their content", (await visible(body.locator("[data-callout]", { hasText: "Check the units." }))) && (await visible(body.locator("table th", { hasText: "Metric" }))));
    check("the equation draws with KaTeX", await visible(body.locator("[data-equation] .katex")));
    check("the diagram draws with Mermaid", await visible(body.locator("[data-diagram-svg] svg"), 20_000));
    await shot(page, "u14-reopened.png");

    phase = "two pages";
    // 3. Two pages on the same document see each other's edits live.
    const page2: Pw = await context.newPage();
    watch(page2, "page 2");
    await page2.goto(`${stack.api}/`);
    await page2.locator(`[data-doc-row="${created}"]`).click();
    await visible(editorOf(page2).getByText("The error rate fell by half."));
    await toEnd(page);
    await page.keyboard.type("Typed on page one.", HUMAN);
    check("an edit on page one shows up on page two", await visible(editorOf(page2).getByText("Typed on page one."), 8000));
    await toEnd(page2);
    await page2.keyboard.type("Typed on page two.", HUMAN);
    check("an edit on page two shows up on page one", await visible(editorOf(page).getByText("Typed on page two."), 8000));
    const both = await until(() => readFileSync(file, "utf8"), (t) => t.includes("Typed on page one.") && t.includes("Typed on page two."), 10_000);
    check("both pages' edits reach the file once", both.split("Typed on page one.").length === 2 && both.split("Typed on page two.").length === 2, both);
    await shot(page2, "u14-second-page.png");

    phase = "lead";
    // 4. The lead's documents tool writes into the open document, and both pages show it.
    const chat = (await http<{ chat: ChatSession }>("POST", url(`/api/workspaces/${ws.id}/chats`), {})).body.chat.id;
    const tap = await openStream(url(`/api/chats/${chat}/stream`));
    await http("POST", url(`/api/chats/${chat}/messages`), {
      prompt: `#u14-doc ${JSON.stringify({ action: "patch", path: created, edits: [{ find: "The error rate fell by half.", replace: "The error rate fell by half.\n\nThe lead drafted this paragraph." }] })}`,
    });
    const result = (await tap.next((e) => e.type === "tool_result", 30_000)) as Extract<StreamEvent, { type: "tool_result" }>;
    await tap.next((e) => e.type === "run_end", 30_000);
    tap.close();
    check("the lead's patch reports that the owner has the document open", /The owner has it open/.test(result.output), result.output);
    check("the lead's paragraph appears in both open pages", (await visible(editorOf(page).getByText("The lead drafted this paragraph."), 8000)) && (await visible(editorOf(page2).getByText("The lead drafted this paragraph."), 8000)));
    check("the page shows the lead editing it", await visible(page.locator('[data-doc-agent="main"]'), 5000));
    await shot(page, "u14-lead-wrote.png");
    const merged = await until(() => readFileSync(file, "utf8"), (t) => t.includes("The lead drafted this paragraph.") && t.includes("Typed on page two."), 5000);
    check("after the lead's write the file keeps the owner's text and the lead's", merged.includes("Typed on page one.") && merged.includes("The lead drafted this paragraph.") && merged.split("The lead drafted this paragraph.").length === 2, merged);

    // 5. Dark theme look, for the record.
    await page.evaluate(() => document.documentElement.classList.add("dark"));
    await shot(page, "u14-dark.png");
    if (errors.length) writeFileSync(join(SHOTS, "u14-console-errors.txt"), errors.join("\n\n"));
    check("no console errors on either page", errors.length === 0, errors);
  } finally {
    await browser.close();
  }
}

await finish();
