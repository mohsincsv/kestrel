// U25: a finished run accounts for its own time, tokens and money, from the real gate and the real ledger. The clock is real,
// because the point is where time goes; the model is a mock that takes a known time and reports known tokens.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calculateCost, type Usage } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { listedPrice } from "../../server/bridge/models.js";
import { TIERS } from "../../server/bridge/models-file.js";
import { CONNECTIONS } from "../../server/bridge/providers.js";
import type { RunDetail, TrajectoryRecord } from "../../shared/swarm.js";
import { SystemClock } from "../../server/swarm/clock.js";
import { SwarmService } from "../../server/swarm/index.js";
import { DEFAULT_CASCADE, ModelCascade, type ModelClient, SpendLedger } from "../../server/swarm/model-cascade.js";
import { removeTree } from "../../server/swarm/sandbox.js";
import { PatchAuditor, PatchWorker } from "../../server/swarm/workers.js";
import { check, finish } from "./harness.js";
import { patchOf, slotOf, writeNumbersProgram } from "./swarm-fixture.js";

const tmp = mkdtempSync(join(tmpdir(), "kestrel-u25-"));
process.on("exit", () => removeTree(tmp));
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
const THINK_MS = 150;

// Slot 0 wins, slot 1 fails rung 0, slot 2 replies with nothing usable, slot 3 repeats slot 0's change.
const reply = (index: number, wave: number) => (index === 1 ? patchOf("b.txt", "-1") : index === 2 ? "I have no idea." : patchOf("c.txt", String(wave * 10)));
let audits = 0;
const modelClient: ModelClient = {
  async complete(_tier, req) {
    if (req.system?.includes("#kestrel-swarm audit")) {
      audits++;
      return { text: "VERDICT: PASS\nREASON: plain arithmetic", inputTokens: 40, outputTokens: 10, costUsd: 0.002, model: "mock" };
    }
    if (req.prompt.includes("#kestrel-swarm synthesis")) return { text: "", inputTokens: 1, outputTokens: 1, costUsd: 0.001, model: "mock" };
    const { index, wave } = slotOf(req.prompt);
    await new Promise((r) => setTimeout(r, THINK_MS));
    return { text: reply(index, wave), inputTokens: 200, outputTokens: 100, costUsd: 0.001, model: "mock" };
  },
};

console.log("== where a run's time and money went");
const home = join(tmp, "home");
const svc = new SwarmService({ home, modelClient, worker: (c) => new PatchWorker(c), auditor: (c) => new PatchAuditor(c), jail: "auto", rng: () => 0.5 });
const program = svc.createProgram(writeNumbersProgram(join(tmp, "src"), { audit: { maxBytes: 10_000 }, niches: [{ metric: "c", min: 0, max: 40, bins: 4 }] }));
const started = svc.startRun(program.id, { waves: 2, waveSize: 4, concurrency: 1 });
const done = await svc.whenStopped(started.id);
const detail: RunDetail = svc.run(started.id);
const slot = (wave: number, index: number): TrajectoryRecord => detail.waves[wave - 1].trajectories.find((t) => t.index === index)!;
const all = detail.waves.flatMap((w) => w.trajectories);
check("the run finished its two waves with a promotion in each", done.stopReason === "waves-done" && done.promotions === 2, done);
check("every trajectory reports its cost", all.length === 8 && all.every((t) => t.cost !== undefined));
check("worker time covers the model's thinking time", all.every((t) => t.cost!.workMs >= THINK_MS - 5), all.map((t) => t.cost!.workMs));
check("with one worker slot, a later trajectory waits for the ones before it", slot(1, 0).cost!.queueMs < THINK_MS && slot(1, 3).cost!.queueMs >= 3 * THINK_MS - 15, detail.waves[0].trajectories.map((t) => t.cost!.queueMs));
check("a winner is charged for its rungs and for its readings beside the head", slot(1, 0).status === "promoted" && slot(1, 0).cost!.verifyMs > 0 && slot(1, 0).cost!.promoteMs > slot(1, 0).cost!.verifyMs / 3, slot(1, 0));
check("a candidate that failed rung 0 paid for a rung and for no promotion", slot(1, 1).status === "pruned" && slot(1, 1).cost!.verifyMs > 0 && slot(1, 1).cost!.promoteMs === 0, slot(1, 1));
check("a worker that produced nothing cost work and no verification", slot(1, 2).status === "failed" && slot(1, 2).cost!.verifyMs === 0 && slot(1, 2).cost!.calls === 1, slot(1, 2));
check("tokens and money come from the ledger, the audit's included", slot(1, 0).cost!.calls >= 2 && near(slot(1, 0).cost!.usd, 0.001 + 0.002 * (slot(1, 0).cost!.calls - 1)) && slot(1, 1).cost!.inputTokens === 200 && slot(1, 1).cost!.outputTokens === 100 && near(slot(1, 1).cost!.usd, 0.001), [slot(1, 0).cost, slot(1, 1).cost]);
check("the handoff's size is the parent text the worker was shown", slot(1, 0).cost!.handoffBytes === 6, slot(1, 0).cost);
check("the trajectories add up to the run's whole spend", audits > 0 && near(all.reduce((s, t) => s + t.cost!.usd, 0), done.spendUsd) && near(done.cost!.usd, done.spendUsd), { cost: done.cost, spendUsd: done.spendUsd });
check("wasted spend is what went on failed and pruned trajectories", near(done.cost!.wastedUsd, all.filter((t) => ["failed", "pruned", "abandoned"].includes(t.status)).reduce((s, t) => s + t.cost!.usd, 0)) && done.cost!.wastedUsd > 0 && done.cost!.wastedUsd < done.spendUsd, done.cost);

console.log("== coverage beside the best score");
const [w1, w2] = detail.waves.map((w) => w.stats!);
check("coverage counts distinct candidates tried and verified", w1.coverage!.tried === 2 && w1.coverage!.verified === 1 && w2.coverage!.verified === 2, [w1.coverage, w2.coverage]);
check("niche coverage counts filled cells of the grid", w1.coverage!.niches!.total === 4 && w2.coverage!.niches!.filled > w1.coverage!.niches!.filled - 1 && w2.coverage!.niches!.filled >= 2, [w1.coverage, w2.coverage]);
check("each wave records the run's spend so far, so a score can be read against money", w1.spendUsd! > 0 && w2.spendUsd! > w1.spendUsd! && near(w2.spendUsd!, done.spendUsd));
check("wave costs add up to the run's", near(w1.cost!.usd + w2.cost!.usd, done.cost!.usd) && Math.abs(w1.cost!.workMs + w2.cost!.workMs - done.cost!.workMs) < 1);
check("a spend event names the trajectory it was for", svc.events(started.id).filter((e) => e.type === "spend").every((e) => e.type === "spend" && all.some((t) => t.id === e.trajectoryId)));

console.log("== records");
check("the run list carries the totals", near(svc.runs(program.id)[0].cost!.usd, done.spendUsd) && svc.runs(program.id)[0].coverage!.verified === 2);
const { cost: _c, coverage: _v, ...old } = detail;
const strip = { ...old, waves: old.waves.map(({ stats, ...w }) => ({ ...w, stats: stats && { ...stats, cost: undefined, coverage: undefined, spendUsd: undefined }, trajectories: w.trajectories.map(({ cost: _x, ...t }) => t) })) };
svc["store"].writeRun(program.id, strip as never);
await svc.shutdown();
const again = new SwarmService({ home, modelClient, worker: (c) => new PatchWorker(c), jail: "auto" });
check("a run recorded before costs were kept still opens", again.run(started.id).waves.length === 2 && again.run(started.id).cost === undefined && again.runs(program.id).length === 1);
await again.shutdown();

console.log("== what a call reserves");
const runtime = await ModelRuntime.create({ authPath: join(tmp, "auth.json"), modelsPath: join(tmp, "models.json") });
const picks = CONNECTIONS.flatMap((c) => (c.kind === "pi" ? TIERS.map((tier) => ({ tier, name: `${c.provider}/${c.picks[tier]}`, model: runtime.getModel(c.provider, c.picks[tier])! })) : []));
const ledger = new SpendLedger(join(tmp, "reserve.jsonl"), SystemClock);
const short: unknown[] = [];
for (const { tier, name, model } of picks) {
  const config = { ...DEFAULT_CASCADE, rules: { ...DEFAULT_CASCADE.rules, audit: tier }, perRunCapUsd: 1000, dailyCapUsd: 1000 };
  const cascade = new ModelCascade({ client: modelClient, ledger, config: () => config, emit: () => {}, listed: (_on, inputTokens) => listedPrice(model, inputTokens) });
  // The dearest a request of this size can be: every byte a token, all of it written to the cache, and an answer as long as is allowed.
  for (const bytes of [1_000, 90_000, 300_000]) {
    const ticket = cascade.beginCall(name, "audit", { inputBytes: bytes });
    const usage: Usage = { input: 0, output: ticket.maxTokens, cacheRead: 0, cacheWrite: bytes, totalTokens: bytes + ticket.maxTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    ticket.succeed({ inputTokens: bytes, outputTokens: ticket.maxTokens, costUsd: calculateCost(model, usage).total, model: name });
    const line = ledger.recent(1)[0];
    if (line.overrun || line.costUsd <= 0) short.push({ name, bytes, cost: line.costUsd, reserved: line.reservedUsd });
  }
}
check("the dearest call to every model Kestrel picks by default costs no more than it reserved", picks.length === 9 && !short.length, short);
finish();
