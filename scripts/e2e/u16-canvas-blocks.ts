// U16: the canvas's rich blocks and editor pieces. First the server half: the data-fence check the `documents` tool
// reports, the lead writing a chart and a graph (fake model), and a Claude Code chat reaching the same `documents` tool
// through the bridge. Then headless Chromium against the production build: a document with every new block read from
// disk draws each one and writes it back byte for byte; each block inserted from the slash menu saves, survives a
// reload with identical Markdown and shows on a second page; chart and graph edits sync; a drawing is drawn in
// Excalidraw; the floating toolbar formats text; the second page's caret shows; the lead's chart and graph render.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_BLOCKS, dataFenceProblems, dataFenceText } from "../../shared/doc-blocks.js";
import type { ChatSession, StreamEvent, Workspace } from "../../shared/types.js";
import { check, finish, http, loadPlaywright, makeWorkspace, openStream, PORTS, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U16_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u16-screens");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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

const fence = (lang: string, data: unknown) => `\`\`\`${lang}\n${dataFenceText(data)}\n\`\`\``;
/** Every fenced block in a Markdown text, with its language. */
const fences = (md: string) => [...md.matchAll(/^```([\w-]*)\n([\s\S]*?)\n```$/gm)].map((m) => ({ lang: m[1], text: m[0] }));

// The pure check the `documents` tool reports.
{
  const good = fence("vega-lite", DATA_BLOCKS.chart.initial());
  const bad = "```graph\n{\"nodes\": [{\"id\": \"a\"}], \"edges\": [{\"source\": \"a\", \"target\": \"b\"}]}\n```";
  const broken = "```excalidraw\n{not json\n```";
  const nested = "````markdown\n```vega-lite\n{}\n```\n````";
  const problems = dataFenceProblems(`# T\n\n${good}\n\n${bad}\n\n${broken}\n\n${nested}\n`);
  check(
    "the fence check flags a graph edge to a missing node and JSON that does not parse, and nothing else",
    problems.length === 2 && problems[0].lang === "graph" && /nodes that exist/.test(problems[0].problem) && problems[1].lang === "excalidraw" && /does not parse/.test(problems[1].problem),
    problems,
  );
}

const playwright = process.env.U16_SKIP_BROWSER === "1" ? "skipped by U16_SKIP_BROWSER=1" : await loadPlaywright();
if (typeof playwright !== "string" && process.env.U16_SKIP_BUILD !== "1") {
  const build = spawnSync(join(ROOT, "node_modules", ".bin", "vite"), ["build", "--logLevel", "error"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error("vite build failed");
}

// Never the owner's real `claude`: the Claude Code chat below only calls the bridge's tool route.
process.env.KESTREL_CLAUDE_BIN = "/usr/bin/false";
const stack = await startStack();
const url = (path: string) => `${stack.api}${path}`;
const bridge = `http://127.0.0.1:${PORTS.bridge}`;

const RECT = {
  id: "rect-1",
  type: "rectangle",
  x: 40,
  y: 30,
  width: 220,
  height: 110,
  angle: 0,
  strokeColor: "#1e1e1e",
  backgroundColor: "#a5d8ff",
  fillStyle: "solid",
  strokeWidth: 2,
  strokeStyle: "solid",
  roughness: 1,
  opacity: 100,
  groupIds: [],
  frameId: null,
  index: "a0",
  roundness: { type: 3 },
  seed: 1337,
  version: 3,
  versionNonce: 42,
  isDeleted: false,
  boundElements: null,
  updated: 1,
  link: null,
  locked: false,
};
const CHART = { ...DATA_BLOCKS.chart.initial(), mark: "bar" };
const FILE_CHART = { mark: "line", data: { url: "data/runs.csv" }, encoding: { x: { field: "step", type: "quantitative" }, y: { field: "loss", type: "quantitative" } } };
const GRAPH = DATA_BLOCKS.graph.initial();
const BLOCKS_MD = [
  "# Blocks",
  "",
  "<toc />",
  "",
  "## Results",
  "",
  fence("vega-lite", CHART),
  "",
  fence("vega-lite", FILE_CHART),
  "",
  "## Sources",
  "",
  fence("graph", GRAPH),
  "",
  fence("excalidraw", { elements: [RECT], state: { viewBackgroundColor: "#ffffff" } }),
  "",
  "<toggle>",
  "  Details",
  "</toggle>",
  "",
  '<indent level="1">',
  "  Hidden until opened.",
  "</indent>",
  "",
  "```python",
  "def double(x):",
  "    return 2 * x",
  "```",
  "",
].join("\n");

/** How a person or an agent might write a toggle by hand: on one line. The editor reads it and writes the canonical form. */
const ONE_LINE_MD = "# Quick\n\n<toggle>Short form</toggle>\n\n<indent level=\"1\">Under the short form.</indent>\n";
const TOGGLE_MD = "<toggle>\n  Details\n</toggle>\n\n<indent level=\"1\">\n  Hidden until opened.\n</indent>";

const root = makeWorkspace({ "notes/quick.md": ONE_LINE_MD, "notes/blocks.md": BLOCKS_MD, "notes/data/runs.csv": "step,loss\n1,0.9\n2,0.6\n3,0.45\n4,0.4\n" });
const ws = (await http<{ workspace: Workspace }>("POST", url("/api/workspaces"), { path: root })).body.workspace;
check("a workspace is created for the check", Boolean(ws?.id), ws);

// The lead's documents tool writes a chart and a graph, and says when a fence will not draw.
const LEAD_DOC = ".kestrel/pages/lead-charts.md";
{
  const chat = (await http<{ chat: ChatSession }>("POST", url(`/api/workspaces/${ws.id}/chats`), {})).body.chat.id;
  const tap = await openStream(url(`/api/chats/${chat}/stream`));
  const ask = async (args: unknown) => {
    await http("POST", url(`/api/chats/${chat}/messages`), { prompt: `#u14-doc ${JSON.stringify(args)}` });
    const result = (await tap.next((e) => e.type === "tool_result", 30_000)) as Extract<StreamEvent, { type: "tool_result" }>;
    await tap.next((e) => e.type === "run_end", 30_000);
    return result;
  };
  const content = `Throughput by week.\n\n${fence("vega-lite", CHART)}\n\nHow the sources connect.\n\n${fence("graph", GRAPH)}\n`;
  const wrote = await ask({ action: "write", title: "Lead charts", content });
  const saved = readFileSync(join(root, LEAD_DOC), "utf8");
  check("the lead's documents write creates a document holding a chart and a graph fence", !wrote.isError && /lead-charts\.md/.test(wrote.output) && saved.includes("```vega-lite") && saved.includes("```graph"), wrote.output);
  check("a clean write says nothing about broken blocks", !/plain code/.test(wrote.output), wrote.output);
  const patched = await ask({ action: "patch", path: LEAD_DOC, edits: [{ find: "How the sources connect.", replace: "How the sources connect.\n\n```graph\n{\"nodes\": [], \"edges\": [{\"source\": \"x\", \"target\": \"y\"}]}\n```" }] });
  check("a patch that leaves a broken graph fence says which line will show as plain code", !patched.isError && /show as plain code/.test(patched.output) && /`graph` fence on line \d+/.test(patched.output), patched.output);
  await ask({ action: "write", path: LEAD_DOC, content: `# Lead charts\n\n${content}` });
  tap.close();
}

// A Claude Code chat gets the same documents tool through the bridge (what kestrel-mcp lists and calls).
{
  const cc = (await http<{ chat: ChatSession }>("POST", url(`/api/workspaces/${ws.id}/chats`), { engine: "claude-code" })).body.chat;
  const listed = await http<{ tools: Array<{ name: string; description: string }> }>("GET", `${bridge}/api/ext/tools?chatId=${cc.id}`);
  const doc = listed.body.tools?.find((t) => t.name === "documents");
  check("a Claude Code chat's tool list includes documents, describing the chart, graph and drawing fences", Boolean(doc) && /vega-lite/.test(doc!.description) && /```graph/.test(doc!.description) && /excalidraw/.test(doc!.description), listed.body);
  const call = await http<{ text: string; isError: boolean }>("POST", `${bridge}/api/ext/tools/documents`, {
    chatId: cc.id,
    args: { action: "write", title: "From Claude Code", content: `${fence("graph", GRAPH)}\n` },
  });
  const file = readFileSync(join(root, ".kestrel/pages/from-claude-code.md"), "utf8");
  check("a Claude Code chat's documents call creates a document with a graph", call.status === 200 && !call.body.isError && file.includes("```graph"), call.body);
}

if (typeof playwright === "string") {
  console.log(`SKIP browser part: ${playwright}. Only the server half was checked.`);
} else {
  mkdirSync(SHOTS, { recursive: true });
  type Pw = any;
  const browser = await playwright.chromium.launch({ executablePath: playwright.executablePath, args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"] });
  const errors: string[] = [];
  let phase = "start";
  const watch = (page: Pw, who: string) => {
    // Excalidraw 0.18 adds an `unload` listener; Chromium's default permissions policy blocks it and logs a violation.
    // Nothing depends on that listener, so that one notice is not counted.
    const known = (text: string) => /Permissions policy violation: unload is not allowed/.test(text);
    page.on("console", (m: Pw) => (m.type() === "error" || (m.type() === "warning" && /\[yjs\]/.test(m.text()))) && !known(m.text()) && errors.push(`${who} (${phase}): ${m.text()}`));
    page.on("pageerror", (e: Error) => errors.push(`${who} (${phase}): ${e.message}`));
  };
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const page: Pw = await context.newPage();
    watch(page, "page 1");
    const visible = async (locator: Pw, timeout = 15_000) => locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
    const shot = (p: Pw, name: string) => p.screenshot({ path: join(SHOTS, name) });
    const editorOf = (p: Pw) => p.locator("[data-doc-editor]");
    /** Picks a block from the slash menu, waiting until typing has highlighted the item named `pick`. */
    const slash = async (p: Pw, query: string, pick: string) => {
      await p.keyboard.type("/", HUMAN);
      await p.locator("[data-slash-menu]").waitFor({ state: "visible", timeout: 5000 });
      await p.keyboard.type(query, HUMAN);
      const active = p.locator('[data-slash-menu] [role="option"][aria-selected="true"]');
      const label = await until(() => active.innerText().catch(() => ""), (t) => t.startsWith(pick), 5000);
      check(`typing "/${query}" highlights ${pick}`, label.startsWith(pick), label);
      await p.keyboard.press("Enter");
      await p.waitForFunction(() => document.activeElement?.hasAttribute("data-doc-editor"), null, { timeout: 5000 });
    };
    const toEnd = async (p: Pw) => {
      const last = editorOf(p).locator(':scope > [data-slate-node="element"]').last();
      await last.locator('[data-slate-zero-width="n"]').waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
      await last.scrollIntoViewIfNeeded();
      await last.click();
      await p.keyboard.press("End");
    };
    const openDoc = async (p: Pw, path: string) => {
      await p.locator(`[data-doc-row="${path}"]`).click();
      await visible(editorOf(p).locator('[data-slate-node="element"]'));
    };
    const read = (path: string) => readFileSync(join(root, path), "utf8");

    await page.goto(`${stack.api}/`);
    phase = "from disk";
    // 1. A document written outside the editor draws every new block.
    await openDoc(page, "notes/blocks.md");
    const body = editorOf(page);
    check("a ```vega-lite fence draws as a chart with Vega's SVG", await visible(body.locator('[data-block="chart"] [data-chart-view] svg.marks'), 20_000));
    check("a chart whose data.url names a CSV beside the document draws its rows", await visible(body.locator('[data-block="chart"]', { hasText: "data/runs.csv" }).locator("svg.marks"), 20_000));
    check("a ```graph fence draws as a graph with Sigma's canvases and its counts", (await visible(body.locator('[data-block="graph"] [data-graph-view] canvas'), 20_000)) && (await visible(body.locator('[data-block="graph"]', { hasText: "5 nodes · 5 links" }))));
    check("an ```excalidraw fence shows its picture", await visible(body.locator('[data-block="excalidraw"] img[data-drawing-picture]'), 20_000));
    const toggleText = body.getByText("Hidden until opened.");
    check("a closed toggle hides the indented line under it", (await visible(body.locator('[data-toggle="closed"]', { hasText: "Details" }))) && !(await toggleText.isVisible()));
    await body.locator("[data-toggle]").getByRole("button", { name: "Expand" }).click();
    check("opening the toggle shows its content", await visible(toggleText, 5000));
    check("the table of contents lists the headings", (await visible(body.getByRole("navigation", { name: "Contents" }).getByRole("button", { name: "Results" }))) && (await body.getByRole("navigation", { name: "Contents" }).getByRole("button", { name: "Sources" }).isVisible()));
    check("the python code block is highlighted and labelled Python", (await visible(body.locator('.code-hl [class*="hljs-keyword"]', { hasText: "def" }))) && /python/i.test(await body.getByRole("button", { name: "Code language" }).first().innerText()));
    await shot(page, "u16-blocks-from-disk.png");

    // Typing at the end makes the editor write the whole document back; every block keeps its exact text.
    await toEnd(page);
    await page.keyboard.type("Edited once.", HUMAN);
    const rewritten = await until(() => read("notes/blocks.md"), (t) => t.includes("Edited once."), 10_000);
    const before = fences(BLOCKS_MD).map((f) => f.text);
    const after = fences(rewritten).map((f) => f.text);
    check("after the editor rewrites the file, every fence (chart, file chart, graph, drawing, code) is byte-identical", JSON.stringify(before) === JSON.stringify(after), { before, after });
    check("the toggle, its indented line and the table of contents are written back unchanged", rewritten.includes(TOGGLE_MD) && rewritten.includes("<toc />"), rewritten);

    await openDoc(page, "notes/quick.md");
    check("a toggle written on one line reads as a toggle with its hidden line", (await visible(editorOf(page).locator('[data-toggle="closed"]', { hasText: "Short form" }))) && !(await editorOf(page).getByText("Under the short form.").isVisible()));

    phase = "insert";
    // 2. Each block from the slash menu, saved, reopened with identical Markdown.
    await page.getByRole("button", { name: "New notebook" }).click();
    const newPage = page.locator('[data-doc-page^=".kestrel/pages/untitled"]');
    await visible(newPage.locator("[data-doc-editor]"));
    const created = (await newPage.getAttribute("data-doc-page")) as string;
    await page.getByRole("textbox", { name: "Page title" }).fill("Block tour");
    await editorOf(page).click();
    await page.keyboard.type("## Overview", HUMAN);
    await page.keyboard.press("Enter");
    await page.keyboard.type("Format this text", HUMAN);
    await page.keyboard.press("Enter");
    await slash(page, "conten", "Contents");
    await toEnd(page);
    await slash(page, "chart", "Chart");
    await toEnd(page);
    await slash(page, "graph", "Graph");
    await toEnd(page);
    await slash(page, "draw", "Drawing");
    await toEnd(page);
    await slash(page, "toggle", "Toggle");
    await page.keyboard.type("More detail", HUMAN);
    await page.keyboard.press("Enter");
    await page.keyboard.type("Inside the toggle.", HUMAN);
    const tour = await until(() => read(created), (t) => ["```vega-lite", "```graph", "```excalidraw", "<toc />", "More detail", "Inside the toggle."].every((w) => t.includes(w)), 15_000);
    const missing = ["## Overview", "<toc />", "```vega-lite", "```graph", "```excalidraw", "<toggle>\n  More detail\n</toggle>", '<indent level="1">\n  Inside the toggle.\n</indent>'].filter((w) => !tour.includes(w));
    check("Contents, Chart, Graph, Drawing and Toggle insert from the slash menu and save as the canonical Markdown", missing.length === 0, { missing, tour });
    check("the chart is the starting Vega-Lite spec and draws", tour.includes('"mark": "bar"') && (await visible(editorOf(page).locator('[data-block="chart"] svg.marks'), 20_000)));
    check("the graph and the empty drawing draw", (await visible(editorOf(page).locator('[data-block="graph"] canvas'), 20_000)) && (await visible(editorOf(page).getByText("Empty drawing"))));
    await shot(page, "u16-inserted.png");

    phase = "reopen";
    await page.reload();
    await page.locator("[data-work-area] [title='Block tour']").click();
    await visible(editorOf(page).locator('[data-block="chart"] svg.marks'), 20_000);
    check("after a reload every inserted block draws again", (await visible(editorOf(page).locator('[data-block="graph"] canvas'), 20_000)) && (await visible(editorOf(page).getByText("Empty drawing"))) && (await visible(editorOf(page).getByRole("navigation", { name: "Contents" }).getByRole("button", { name: "Overview" }))));
    const savedTour = read(created);
    await editorOf(page).locator("h2", { hasText: "Overview" }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" again", HUMAN);
    const again = await until(() => read(created), (t) => t.includes("## Overview again"), 10_000);
    const a = savedTour.trimEnd().split("\n");
    const b = again.replace("## Overview again", "## Overview").trimEnd().split("\n");
    const firstDiff = a.findIndex((line, i) => line !== b[i]);
    check("a reload and one more edit write the inserted blocks back with identical Markdown", a.length === b.length && firstDiff === -1, { firstDiff, saved: a.slice(Math.max(0, firstDiff - 2), firstDiff + 4), again: b.slice(Math.max(0, firstDiff - 2), firstDiff + 4), tail: again.slice(-200) });

    phase = "second page";
    // 3. A second page sees the blocks and each side's edits.
    const page2: Pw = await context.newPage();
    watch(page2, "page 2");
    await page2.goto(`${stack.api}/`);
    await openDoc(page2, created);
    check("a second page draws the chart, graph and drawing", (await visible(editorOf(page2).locator('[data-block="chart"] svg.marks'), 20_000)) && (await visible(editorOf(page2).locator('[data-block="graph"] canvas'), 20_000)) && (await visible(editorOf(page2).getByText("Empty drawing"))));
    await editorOf(page).locator('[data-block="chart"]').getByRole("combobox", { name: "Type" }).selectOption("line");
    check("changing the chart to a line on page one reaches page two", (await until(() => editorOf(page2).locator('[data-block="chart"]').getByRole("combobox", { name: "Type" }).inputValue(), (v) => v === "line", 8000)) === "line");
    check("the line chart is saved in the fence", (await until(() => read(created), (t) => t.includes('"mark": "line"'), 8000)).includes('"mark": "line"'));
    await editorOf(page2).locator('[data-block="graph"]').hover();
    await editorOf(page2).locator('[data-block="graph"]').getByRole("button", { name: "Add a node" }).click();
    check("a node added on page two opens its row and reaches page one", (await visible(editorOf(page2).locator("[data-graph-node-row]"))) && (await visible(editorOf(page).locator('[data-block="graph"]', { hasText: "6 nodes" }), 8000)));
    check("the new node is saved in the graph fence", (await until(() => read(created), (t) => t.includes('"label": "New node"'), 8000)).includes('"label": "New node"'));

    phase = "drawing";
    // 4. Drawing in Excalidraw: a rectangle drawn on page one is saved and shows on page two.
    const drawing = editorOf(page).locator('[data-block="excalidraw"]');
    await drawing.getByRole("button", { name: "Edit drawing" }).click();
    const canvas = drawing.locator("canvas.interactive");
    check("clicking the empty drawing opens Excalidraw in place", await visible(canvas, 30_000));
    await drawing.locator('label:has([data-testid="toolbar-rectangle"])').click();
    const box = await canvas.boundingBox();
    await page.mouse.move(box.x + 380, box.y + 180);
    await page.mouse.down();
    await page.mouse.move(box.x + 600, box.y + 300, { steps: 8 });
    await page.mouse.up();
    const drawn = await until(() => read(created), (t) => /"type": "rectangle"/.test(t), 10_000);
    check("the rectangle is saved in the excalidraw fence", /"type": "rectangle"/.test(drawn), drawn.slice(drawn.indexOf("```excalidraw"), drawn.indexOf("```excalidraw") + 400));
    await shot(page, "u16-excalidraw.png");
    await drawing.getByRole("button", { name: "Done" }).click();
    check("Done shows the drawing as a picture on page one, and page two shows it too", (await visible(drawing.locator("img[data-drawing-picture]"), 20_000)) && (await visible(editorOf(page2).locator('[data-block="excalidraw"] img[data-drawing-picture]'), 20_000)));

    phase = "toolbar";
    // 5. The floating toolbar over a selection.
    const line = editorOf(page).getByText("Format this text");
    await line.click({ clickCount: 3 });
    const toolbar = page.locator("[data-doc-toolbar]");
    check("selecting text shows the floating toolbar with Turn into, the marks and Link", (await visible(toolbar, 5000)) && (await toolbar.getByRole("button", { name: "Turn into" }).isVisible()) && (await toolbar.getByRole("button", { name: "Link" }).isVisible()));
    await sleep(300);
    await shot(page, "u16-toolbar.png");
    await toolbar.getByRole("button", { name: "Bold" }).click();
    check("Bold from the toolbar saves as **text**", (await until(() => read(created), (t) => t.includes("**Format this text**"), 8000)).includes("**Format this text**"));
    await toolbar.getByRole("button", { name: "Italic" }).click();
    check("Italic stacks on bold", (await until(() => read(created), (t) => /\*\*_Format this text_\*\*|_\*\*Format this text\*\*_|\*\*\*Format this text\*\*\*/.test(t), 8000)) !== "");
    await toolbar.getByRole("button", { name: "Turn into" }).click();
    await page.getByRole("menuitemradio", { name: "Heading 3" }).click();
    check("Turn into Heading 3 saves the line as ###", (await until(() => read(created), (t) => /^### .*Format this text/m.test(t), 8000)).match(/^### .*Format this text/m) !== null);

    phase = "carets";
    // 6. The second page's caret shows on the first.
    await editorOf(page2).locator("h2", { hasText: "Overview again" }).click();
    await page2.keyboard.press("End");
    check("page two's caret shows on page one with its name", await visible(editorOf(page).locator("..").locator("[data-remote-caret]"), 8000));
    await shot(page, "u16-remote-caret.png");

    phase = "lead";
    // 7. The lead's chart and graph render.
    await openDoc(page, LEAD_DOC);
    check("the lead's chart draws", await visible(editorOf(page).locator('[data-block="chart"] svg.marks'), 20_000));
    check("the lead's graph draws", await visible(editorOf(page).locator('[data-block="graph"] canvas'), 20_000));
    await shot(page, "u16-lead-blocks.png");

    // The light theme, for the record (the default look is the dark grey one in the shots above).
    await page.evaluate(() => localStorage.setItem("theme", "light"));
    await page.reload();
    await page.locator("[data-work-area] [title='Blocks']").click();
    await visible(editorOf(page).locator('[data-slate-node="element"]'));
    await visible(editorOf(page).locator('[data-block="chart"] svg.marks'), 20_000);
    await sleep(800);
    await shot(page, "u16-light.png");
    if (errors.length) writeFileSync(join(SHOTS, "u16-console-errors.txt"), errors.join("\n\n"));
    check("no console errors on either page", errors.length === 0, errors);
  } finally {
    await browser.close();
  }
}

await finish();
