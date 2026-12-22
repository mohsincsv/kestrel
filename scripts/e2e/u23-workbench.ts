// U23: the workbench around the swarm. One headless Chromium (software WebGL) drives the production build against the whole stack with
// the scripted fake model: the sidebar's six surfaces in order, Programs with a one-click example, a run started through the dialog (validated
// before it posts), trajectories and a promotion in the swarm graph, Gates with rung counts, the queue and tabu, Models and budget with spend
// against the caps and editable caps, Notebooks with artifacts, the Feed with the run's milestones, the command palette, and the lead's swarm tool
// starting and stopping a run that the Swarm runs surface then shows.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CascadeView, ProgramDetail, RunReport, RunSummary } from "../../shared/swarm.js";
import { fmtDuration, fmtScore, fmtUsd } from "../../shared/swarm-format.js";
import type { ChatSession, Workspace } from "../../shared/types.js";
import { check, finish, http, loadPlaywright, makeWorkspace, startStack } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.env.U23_SCREENSHOT_DIR || join(tmpdir(), "kestrel-u23-screens");

const playwright = process.env.U23_SKIP_BROWSER === "1" ? "skipped by U23_SKIP_BROWSER=1" : await loadPlaywright();
if (typeof playwright === "string") {
  console.log(`SKIP: ${playwright}. The workbench needs a browser to check.`);
  process.exit(0);
}
if (process.env.U23_SKIP_BUILD !== "1") {
  const build = spawnSync(join(ROOT, "node_modules", ".bin", "vite"), ["build", "--logLevel", "error"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) throw new Error("vite build failed");
}

const claude = mkdtempSync(join(tmpdir(), "kestrel-u23-"));
process.on("exit", () => rmSync(claude, { recursive: true, force: true }));
Object.assign(process.env, { KESTREL_CLAUDE_BIN: join(ROOT, "scripts/e2e/stub-claude-plain.mjs"), STUB_CLAUDE_SCRIPT: join(claude, "script.json"), STUB_CLAUDE_LOG: join(claude, "log") });
writeFileSync(join(claude, "script.json"), JSON.stringify({ mode: "answer" }));
const stack = await startStack({ secondModel: true });
const url = (path: string) => `${stack.api}${path}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(200);
    value = await read();
  }
  return value;
}

const ws = (await http<{ workspace: Workspace }>("POST", url("/api/workspaces"), { path: makeWorkspace({ "notes.txt": "x\n" }) })).body.workspace;
const runsApi = async () => (await http<{ runs: RunSummary[] }>("GET", url("/api/swarm/runs"))).body.runs;
const cascadeApi = async () => (await http<CascadeView>("GET", url("/api/swarm/cascade"))).body;

mkdirSync(SHOTS, { recursive: true });
type Pw = any;
const browser = await playwright.chromium.launch({
  executablePath: playwright.executablePath,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page: Pw = await context.newPage();
  const errors: string[] = [];
  page.on("console", (m: Pw) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e: Error) => errors.push(e.message));
  const visible = async (locator: Pw, timeout = 20_000) => locator.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
  const textOf = async (locator: Pw) => ((await locator.count()) ? ((await locator.first().innerText()) as string) : "");
  const shot = (name: string) => page.screenshot({ path: join(SHOTS, name) });
  const nav = page.locator('nav[aria-label="Workspace"]');
  const open = async (label: string) => nav.getByRole("button", { name: label, exact: true }).click();

  await page.goto(`${stack.api}/`);

  await visible(nav.getByRole("button", { name: "Programs", exact: true }));
  const rows = await nav.locator("button").evaluateAll((els: HTMLElement[]) => els.slice(0, 6).map((e) => e.innerText.split("\n")[0].trim()));
  check("the sidebar lists the six surfaces in order", JSON.stringify(rows) === JSON.stringify(["Programs", "Swarm runs", "Gates", "Notebooks", "Feed", "Models and budget"]), rows);
  check("the old Documents and Agents sections are gone, and Settings sits at the bottom", (await page.getByText("Documents", { exact: true }).count()) === 0 && (await page.getByRole("button", { name: "Settings", exact: true }).count()) === 1);
  check("the first tab is Programs", await visible(page.locator("[data-work-area]").getByText("Programs", { exact: true })));

  check("Programs says what to do when there is nothing yet", (await visible(page.getByText("No programs yet"))) && (await visible(page.getByRole("button", { name: /Start with Faster dedupe/ }))));
  await shot("u23-programs-empty.png");
  await page.getByRole("button", { name: /Start with Faster dedupe/ }).click();
  check("the example is created and opens as a program tab", (await visible(page.getByRole("heading", { name: /Faster dedupe/ }))) && (await visible(page.locator("[data-work-area]").getByTitle("Faster dedupe", { exact: true }))), (await textOf(page.locator("[data-work-area]"))).slice(0, 500));
  check("an unrun program offers to start the first run and shows the seed's files", (await visible(page.getByText("No frontier yet"))) && (await visible(page.locator('[data-artifact-file="src/dedupe.mjs"]'))) && /indexOf/.test(await textOf(page.locator('[data-artifact-file="src/dedupe.mjs"]'))), await textOf(page.locator("[data-artifact-browser]")));
  check("the spec shows the objective, three rungs and the protected path", (await visible(page.getByText("Program spec"))) && (await page.getByText("Smoke", { exact: true }).count()) === 1 && (await visible(page.getByText("tests", { exact: true }))));
  await shot("u23-program-before.png");

  await open("Programs");
  const card = page.locator('[data-program-card="faster-dedupe"]');
  check("Programs shows a card for it, not run yet", (await visible(card)) && /Not run yet/.test(await textOf(card)) && /Lower score is better/.test(await textOf(card)));

  await card.getByRole("button", { name: /Start a run on Faster dedupe/ }).click();
  const dialog = page.getByRole("dialog");
  check("the Start run dialog opens with the program's defaults", (await visible(dialog.getByLabel("Waves"))) && (await dialog.getByLabel("Waves").inputValue()) === "3" && (await dialog.getByLabel("Wave size").inputValue()) === "4");
  await dialog.getByLabel("Waves").fill("0");
  await dialog.getByLabel("Run cap in USD").fill("99");
  await dialog.getByRole("button", { name: "Start run", exact: true }).click();
  check("a bad form says what to fix and posts nothing", /Waves must be a whole number from 1 to 500/.test(await textOf(dialog)) && /per-run cap in Models and budget is \$2\.00/.test(await textOf(dialog)) && (await runsApi()).length === 0, await textOf(dialog));
  await dialog.getByLabel("Waves").fill("2");
  await dialog.getByLabel("Run cap in USD").fill("1");
  await dialog.getByRole("button", { name: "Start run", exact: true }).click();

  const graph = page.locator('[data-swarm-graph^="run-"]');
  check("starting opens the run with its swarm graph on a canvas", (await visible(graph.locator("canvas"), 40_000)) && (await visible(page.locator("[data-work-area]").getByTitle(/^run-[0-9a-f]{8}$/))));
  const runId = (await runsApi())[0].id;
  check("the run is running against the cap the owner typed", (await runsApi()).length === 1 && (await http<{ run: { settings: { runCapUsd?: number } } }>("GET", url(`/api/swarm/runs/${runId}`))).body.run.settings.runCapUsd === 1);
  check("the graph shows the head, three islands and trajectories", (await visible(page.locator('[data-swarm-node="head"]'), 60_000)) && (await page.locator('[data-kind="island"]').count()) === 3 && (await visible(page.locator('[data-swarm-node^="traj:"]'), 60_000)), { islands: await page.locator('[data-kind="island"]').count(), nodes: await page.locator("[data-swarm-node]").evaluateAll((els: HTMLElement[]) => els.map((e) => e.dataset.swarmNode)) });
  check("the event log says what workers are doing in plain words", (await visible(page.locator("[data-event-log]").getByText(/took a lease on island/), 30_000)));
  await shot("u23-run-live.png");
  const badge = page.locator("[data-work-area] h1 [data-epoch-badge]");
  check("the epoch badge starts at v1", /^v1$/.test((await textOf(badge)).trim()), await textOf(badge));
  const raised = await until(async () => (await textOf(badge)).trim(), (t) => /^v([2-9]|\d\d)$/.test(t), 120_000);
  check("a promotion raises the epoch badge", /^v([2-9]|\d\d)$/.test(raised), raised);
  check("the log announces the promotion and the head node follows it", (await visible(page.locator("[data-event-log]").getByText(/^Promoted: worker/))) && (await visible(page.locator('[data-swarm-node="head"]').getByText(raised))));
  check("a promoted trajectory is on the graph", await visible(page.locator('[data-swarm-node^="traj:"][data-status="promoted"]'), 30_000));
  const stoppedPill = page.getByText("All waves ran", { exact: true });
  check("the run ends with its stop reason", await visible(stoppedPill, 120_000));
  check("Stop run is gone once the run has stopped", (await page.getByRole("button", { name: "Stop run" }).count()) === 0);
  const { report } = (await http<{ report: RunReport }>("GET", url(`/api/swarm/runs/${runId}/report`))).body;
  const steps = page.locator("[data-lineage] > li");
  await until(async () => steps.count(), (n) => n === report.promotions.length + 1, 10_000);
  const lineage = await textOf(page.locator("[data-lineage]"));
  check("the run page tells how the head got here: every promotion with both readings, who made it and what changed", (await steps.count()) === report.promotions.length + 1 && report.promotions.every((p) => lineage.includes(`v${p.epoch}`) && lineage.includes(fmtScore(p.score)) && lineage.includes(fmtScore(p.over)) && p.changes.every((c) => lineage.includes(`${c.change} ${c.path}`))) && /asked to .+, working from v1/.test(lineage), lineage);
  check("and how the other workers ended", (await page.locator("[data-endings] > li").count()) === report.endings.length && report.endings.length >= 1, report.endings);
  const cost = report.run.cost!;
  const shares = await textOf(page.locator("[data-run-costs]"));
  check("time and money add up to the run's own record", [cost.workMs, cost.verifyMs, cost.promoteMs, cost.queueMs + cost.verifyWaitMs].every((ms) => shares.includes(fmtDuration(ms))) && shares.includes(fmtUsd(cost.wastedUsd)) && (await page.locator("[data-share]").count()) === 7, { shares, cost });
  const bars = await page.locator('[data-run-costs] [role="img"]').evaluateAll((els: Pw[]) => els.map((el) => [...el.children].reduce((w: number, part: Pw) => w + part.getBoundingClientRect().width, 0) / el.getBoundingClientRect().width));
  check("and each bar is drawn in full", bars.length === 2 && bars.every((share: number) => share > 0.9 && share <= 1), bars);
  check("the best score is drawn against what was tried, one point a wave", (await page.locator("[data-coverage-chart] [data-point]").count()) === report.run.wavesRun + 1 && (await textOf(page.locator("[data-coverage-chart]"))).includes(`${report.run.coverage!.tried} tried`));
  await page.locator("[data-coverage-chart]").scrollIntoViewIfNeeded();
  await shot("u23-run-evidence.png");
  await page.locator('[data-swarm-node^="traj:"]').first().click();
  check("clicking a trajectory shows its rung results", await visible(page.locator("[data-trajectory-panel]")));
  const brief = page.locator("[data-trajectory-panel] [data-brief]");
  check("and what that worker was asked to do", (await visible(brief)) && /approach|work away|assumption/.test(await textOf(brief)), await textOf(brief));
  await page.locator("[data-trajectory-panel]").screenshot({ path: join(SHOTS, "u23-worker-panel.png") });
  const log = page.locator("[data-event-log]");
  check("a long verifier note wraps inside the event log", await log.evaluate((el: { scrollWidth: number; clientWidth: number }) => el.scrollWidth <= el.clientWidth + 1));
  await shot("u23-run-done.png");

  await open("Programs");
  check("the program card shows the epoch in an amber badge, the head score and the gain against the seed in emerald", (await visible(card.locator("[data-epoch-badge]"))) && /^v([2-9]|\d\d)$/.test((await textOf(card.locator("[data-epoch-badge]"))).trim()) && /^[\d.]+$/.test((await textOf(card.locator("[data-head-score]"))).trim()) && /^\+\d/.test((await textOf(card.locator("[data-change]"))).trim()), await textOf(card));
  check("its card draws the score by epoch and the islands", (await card.locator('svg[aria-label^="Score by epoch"]').count()) === 1 && (await card.locator('[aria-label^="Best score on each of 3 islands"] span').count()) === 3);
  await shot("u23-programs.png");

  await open("Swarm runs");
  const runRow = page.locator(`[data-swarm-run-row="${runId}"]`);
  check("Swarm runs lists the run with its program, status, wave, epoch and spend against its cap", (await visible(runRow)) && /Faster dedupe/.test(await textOf(runRow)) && /All waves ran/.test(await textOf(runRow)) && /wave 2 of 2/.test(await textOf(runRow)) && /of \$1\.00/.test(await textOf(runRow)), await textOf(runRow));
  check("the swarm monitor is on the page", await visible(page.getByText("Nothing running")));
  await shot("u23-runs.png");

  await open("Gates");
  const rung0 = page.locator('[data-rung-card="0"]');
  check("Gates shows the three rungs", (await visible(rung0)) && (await page.locator("[data-rung-card]").count()) === 3);
  const count = async (rung: number, what: string) => Number((await textOf(page.locator(`[data-rung-card="${rung}"] [data-count="${what}"]`))).trim());
  const [entered0, entered1, entered2] = [await count(0, "entered"), await count(1, "entered"), await count(2, "entered")];
  check("rung counts fall as candidates climb: every candidate enters rung 0, fewer reach rung 2", entered0 >= 3 && entered1 <= entered0 && entered2 <= entered1 && entered2 >= 1 && (await count(0, "failed")) >= 1, { entered0, entered1, entered2 });
  check("it says how many evaluations the ladder saved", /saved/i.test(await textOf(page.getByText("Evaluations saved"))));
  check("the promotion queue lists the promoted candidate with its merge and outcome", (await visible(page.locator("[data-queue-item]").filter({ hasText: /Promoted to v/ }))) && /Clean|Not needed/.test(await textOf(page.locator("[data-queue-item]").first())));
  check("the tabu list shows the failed change with its reason and rung", (await visible(page.locator("[data-tabu]"))) && /rung failed/.test(await textOf(page.locator("[data-tabu]").first())));
  await shot("u23-gates.png");

  await open("Models and budget");
  check("Models and budget shows the cascade, each job on a tier with its model", (await visible(page.locator('[data-cascade-row="explore"]'))) && /fake · fake-model/.test(await textOf(page.locator('[data-cascade-row="audit"]'))));
  const day = await textOf(page.locator("[data-spend-day]"));
  check("spend is metered against the daily cap and each run's cap", /\$0\.0\d+ of \$10\.00/.test(day) && (await visible(page.locator(`[data-spend-run="${runId}"]`))) && /of \$1\.00/.test(await textOf(page.locator(`[data-spend-run="${runId}"]`))), { day, run: await textOf(page.locator(`[data-spend-run="${runId}"]`)) });
  check("recent ledger lines are listed", (await page.locator("[data-ledger-line]").count()) >= 6);
  const jail = (await cascadeApi()).jail;
  check("the jail kind and the unjailed switch are shown plainly", (await page.locator(`[data-jail="${jail}"]`).count()) === 1 && (await page.getByRole("switch", { name: "Allow runs without a jail" }).getAttribute("aria-checked")) === "false" && /could read the verifier's hidden files/.test(await textOf(page.getByText("Allow runs without a jail").locator(".."))));
  await shot("u23-budget.png");
  const source = page.getByRole("group", { name: "Runs use" });
  const explore = page.locator('[data-cascade-row="explore"]');
  await source.getByRole("button", { name: "Claude subscription" }).click();
  check("choosing the Claude subscription shows its models before anything is saved", /claude-code · claude-haiku-5-5/.test(await textOf(explore)) && /count toward your plan's limits/.test(await textOf(page.locator("[data-model-source]"))) && (await cascadeApi()).config.source === "connected", await textOf(explore));
  await page.getByRole("button", { name: "Save cascade" }).click();
  const chosen = await until(cascadeApi, (c) => c.config.source === "claude-code");
  check("saving it moves every tier onto Claude", chosen.config.source === "claude-code" && Object.values(chosen.tiers!).every((t) => t.provider === "claude-code") && chosen.missing.length === 0, chosen.tiers);
  await shot("u23-budget-claude.png");
  await source.getByRole("button", { name: "Connected models" }).click();
  await page.getByRole("button", { name: "Save cascade" }).click();
  check("and back again", (await until(cascadeApi, (c) => c.config.source === "connected")).tiers?.economy.provider !== "claude-code" && /claude/.test(await textOf(explore)) === false);
  await page.getByLabel("Stagnation waves").fill("0");
  await page.getByLabel("Cap per day in USD").fill("1");
  await page.getByLabel("Cap per run in USD").fill("2");
  await page.getByRole("button", { name: "Save cascade" }).click();
  const invalid = await textOf(page.locator("[data-work-area]"));
  check("an invalid cap says why and changes nothing", /whole number of waves from 1 to 50/.test(invalid) && /per-run cap cannot be more than the daily cap/.test(invalid) && (await cascadeApi()).config.dailyCapUsd === 10);
  await page.getByLabel("Stagnation waves").fill("3");
  await page.getByLabel("Cap per day in USD").fill("12.5");
  await page.getByLabel("Cap per run in USD").fill("1.5");
  await page.getByRole("button", { name: "Save cascade" }).click();
  const saved = await until(async () => (await cascadeApi()).config, (c) => c.dailyCapUsd === 12.5);
  check("a valid edit is saved through the API", saved.dailyCapUsd === 12.5 && saved.perRunCapUsd === 1.5 && saved.stagnationWaves === 3, saved);
  await page.getByRole("button", { name: "Add a model" }).click();
  await page.getByRole("button", { name: "Save cascade" }).click();
  check("an extra explore model with no name says what to do", /needs a name like provider\/model/.test(await textOf(page.locator("[data-explorers]"))));
  await page.locator("[data-explorer-row]").getByRole("combobox").fill("second");
  await page.getByRole("option", { name: /fake\/fake\/second/ }).click();
  check("picking a model fills in what its provider charges", (await page.getByLabel("Input price of extra model 1").inputValue()) === "0.5" && (await page.getByLabel("Output price of extra model 1").inputValue()) === "1.6");
  await shot("u23-explorers.png");
  await page.getByRole("button", { name: "Save cascade" }).click();
  const spread = await until(async () => (await cascadeApi()).config.explorers, (list) => list.length === 1);
  check("the extra model is saved with its price", JSON.stringify(spread) === JSON.stringify([{ provider: "fake", model: "fake/second", inputPerMTok: 0.5, outputPerMTok: 1.6 }]), spread);
  await page.getByRole("button", { name: "Remove fake/fake/second" }).click();
  await page.getByRole("button", { name: "Save cascade" }).click();
  check("and can be taken off again", (await until(async () => (await cascadeApi()).config.explorers, (list) => list.length === 0)).length === 0);
  check("the page shows the new caps", await visible(page.locator("[data-spend-day]").getByText(/of \$12\.50/)));
  await page.getByRole("switch", { name: "Allow runs without a jail" }).click();
  check("the unjailed switch is saved", (await until(async () => (await cascadeApi()).settings.allowUnjailed, Boolean)) === true);
  await page.getByRole("switch", { name: "Allow runs without a jail" }).click();
  check("and can be turned off again", (await until(async () => (await cascadeApi()).settings.allowUnjailed, (v) => v === false)) === false);

  await open("Notebooks");
  check("Notebooks says there are none yet and offers to start one", (await visible(page.getByText("No notebooks in this folder yet"))) && (await visible(page.getByRole("button", { name: "New notebook" }))));
  await page.getByRole("button", { name: "New notebook" }).first().click();
  check("a new notebook opens as a tab", await visible(page.locator("[data-work-area] [title='Untitled']")));
  await open("Notebooks");
  check("the notebook is listed", await visible(page.locator("[data-notebook-row]")));
  const files = page.locator("[data-artifact-browser]");
  check("Artifacts lists the head, elites and seed with a read-only viewer on the head's files", (await visible(files.getByRole("option", { name: /Head v/ }))) && (await visible(files.locator('[data-artifact-file="src/dedupe.mjs"]'))) && /new Set/.test(await textOf(files.locator('[data-artifact-file="src/dedupe.mjs"]'))) && /read only/.test(await textOf(files)), await textOf(files));
  await files.getByRole("option", { name: /Seed/ }).click();
  check("choosing the seed shows the original file", await until(async () => textOf(files.locator('[data-artifact-file="src/dedupe.mjs"]')), (t) => /indexOf/.test(t)).then((t) => /indexOf/.test(t)));
  await shot("u23-notebooks.png");

  await open("Feed");
  check("the Feed lists channels, crew and chats under its heading", (await visible(page.getByRole("region", { name: "Channels" }).getByText("general"))) && (await visible(page.getByRole("region", { name: "Crew" }).getByText("Critic"))));
  await shot("u23-feed.png");
  await page.getByRole("region", { name: "Channels" }).getByText("general").click();
  const channelText = async () => textOf(page.locator("[data-work-area]"));
  const notes = await until(channelText, (t) => /started on Faster dedupe/.test(t) && /moved to v\d+: score/.test(t) && /stopped \(all planned waves ran\)/.test(t));
  check("the run's milestones are in #general, started, promoted and stopped", /Run run-[0-9a-f]{8} started on Faster dedupe: 2 waves of 4/.test(notes) && /Faster dedupe moved to v\d+: score/.test(notes) && /stopped \(all planned waves ran\)/.test(notes), notes.slice(-600));

  const chat = (await http<{ chat: ChatSession }>("POST", url(`/api/workspaces/${ws.id}/chats`), {})).body.chat.id;
  await http("POST", url(`/api/chats/${chat}/messages`), { prompt: `#swarm-tool ${JSON.stringify({ action: "start_run", program_id: "faster-dedupe", waves: 40, wave_size: 4 })}` });
  const started = await until(runsApi, (rs) => rs.some((r) => r.id !== runId && r.status === "running"), 30_000);
  const leadRun = started.find((r) => r.id !== runId)!;
  check("the lead's swarm tool starts a run", Boolean(leadRun) && leadRun.programId === "faster-dedupe", started);
  await open("Swarm runs");
  const leadRow = page.locator(`[data-swarm-run-row="${leadRun.id}"]`);
  check("Swarm runs shows it running, and the sidebar counts it", (await visible(leadRow)) && /Running/.test(await textOf(leadRow)) && /^1/.test((await textOf(nav.locator("button", { hasText: "Swarm runs" }))).split("\n").pop()!.trim()));
  await until(async () => (await http("GET", url(`/api/chats/${chat}`))).body, (b: { chat: { running: boolean } }) => !b.chat.running, 20_000);
  await http("POST", url(`/api/chats/${chat}/messages`), { prompt: `#swarm-tool ${JSON.stringify({ action: "stop_run", run_id: leadRun.id })}` });
  const ended = await until(runsApi, (rs) => rs.find((r) => r.id === leadRun.id)?.status === "stopped", 30_000);
  check("the lead's swarm tool stops it", ended.find((r) => r.id === leadRun.id)?.stopReason === "stopped-by-owner", ended);
  check("Swarm runs shows it stopped by you", await visible(leadRow.getByText("Stopped by you", { exact: true }), 15_000));

  const again = await http<{ run: RunSummary }>("POST", url("/api/swarm/programs/faster-dedupe/runs"), { settings: { waves: 40, waveSize: 4, concurrency: 2 } });
  await page.locator(`[data-swarm-run-row="${again.body.run.id}"]`).click();
  await page.getByRole("button", { name: "Stop run" }).click();
  check("Stop run in the run view stops it", await visible(page.getByText("Stopped by you", { exact: true }), 30_000));

  await page.keyboard.press("Meta+k");
  const palette = page.getByPlaceholder(/Jump to a program, run, chat or view/);
  check("the command palette lists every surface", await visible(palette));
  const listed = await page.locator("button[data-active] span.text-lead").allInnerTexts();
  const surfaces = ["Programs", "Swarm runs", "Gates", "Notebooks", "Feed", "Models and budget"];
  check("with an empty query the six surfaces come first", surfaces.every((s, i) => listed[i] === s), listed.slice(0, 8));
  await palette.fill("gates");
  await page.keyboard.press("Enter");
  check("choosing Gates from the palette opens it", await visible(page.getByRole("heading", { name: "Gates", exact: true })));
  await page.keyboard.press("Meta+k");
  await page.getByPlaceholder(/Jump to a program, run, chat or view/).fill("faster");
  check("programs and runs are searchable in the palette", (await visible(page.getByRole("button", { name: /Faster dedupe/ }).filter({ hasText: "Program" }))));
  await page.keyboard.press("Escape");

  check("Cmd+1 still opens the first tab", await (async () => {
    await page.keyboard.press("Meta+1");
    return visible(page.locator("[data-work-area] h1, [data-work-area] h2").first());
  })());

  const modes = ["light", "dark"] as const;
  const surfaceShots: Array<[string, () => Promise<void>]> = [
    ["programs", async () => open("Programs")],
    ["program", async () => (await open("Programs"), page.locator('[data-program-card="faster-dedupe"] button').first().click())],
    ["runs", async () => open("Swarm runs")],
    ["run", async () => (await open("Swarm runs"), page.locator(`[data-swarm-run-row="${runId}"]`).click(), visible(page.locator('[data-swarm-node="head"]'), 30_000).then(() => sleep(1200)))],
    ["run-evidence", async () => page.locator("[data-coverage-chart]").scrollIntoViewIfNeeded()],
    ["gates", async () => open("Gates")],
    ["notebooks", async () => open("Notebooks")],
    ["feed", async () => open("Feed")],
    ["budget", async () => open("Models and budget")],
  ];
  for (const mode of modes) {
    await page.evaluate((m: string) => localStorage.setItem("theme", m), mode);
    await page.reload();
    await visible(nav.getByRole("button", { name: "Programs", exact: true }));
    for (const [name, go] of surfaceShots) {
      await go();
      await sleep(900);
      await shot(`workbench-${name}-${mode}.png`);
    }
  }
  check("every surface was captured in light and dark", true);

  check("no console errors", errors.length === 0, errors);
  console.log(`screenshots: ${SHOTS}`);
} finally {
  await browser.close();
}

await finish();
