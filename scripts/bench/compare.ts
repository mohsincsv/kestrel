// Runs one program under several shapes of swarm, each several times from the same seed and with the same money, and says whether the
// shapes differ by more than their own repeats do. Everything it makes, spending included, stays in the results folder.
//
//   node_modules/.bin/tsx scripts/bench/compare.ts <program folder> --out <new folder> --cap 0.25 --repeats 5 --spend 5 [--arms arms.json]
//
// `--cap` is what one run may spend and `--spend` is what you agree to in all. It uses your connected models and price table. Every call
// reserves the most it could cost before it is sent, so give a run a cap many times that, or arms that run more workers at once stop with
// more of it unspent. The table shows what each arm spent.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { INTERRUPTED } from "../../server/bridge/crew-runs.js";
import { KernelManager } from "../../server/bridge/kernel-manager.js";
import { loadModels } from "../../server/bridge/models.js";
import { PiManagerPool } from "../../server/bridge/pool.js";
import { KESTREL_HOME } from "../../server/engine/crew.js";
import { createSwarmService } from "../../server/swarm/bridge-client.js";
import { CascadeConfigStore } from "../../server/swarm/model-cascade.js";
import type { RunSettings } from "../../shared/swarm.js";
import { type Arm, type ArmRun, summarize } from "./summary.js";

/** Only money ends a run, and no wave without a promotion moves an arm to a dearer model than the others are on. */
const SAME_FOR_ALL = { waves: 500, stopAfterStagnantWaves: 0 } satisfies Partial<RunSettings>;
const NEVER_ESCALATE = 50;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { arms: { type: "string", default: fileURLToPath(new URL("arms.json", import.meta.url)) }, repeats: { type: "string", default: "5" }, cap: { type: "string" }, spend: { type: "string" }, out: { type: "string" } },
});
function fail(message: string): never {
  console.error(message);
  process.exit(2);
}
const positive = (name: "repeats" | "cap" | "spend"): number => {
  const n = Number(values[name]);
  return Number.isFinite(n) && n > 0 ? n : fail(`--${name} must be a number above zero`);
};
const source = resolve(positionals[0] ?? fail("give a program folder"));
const out = resolve(values.out ?? fail("give --out, a new folder for the results"));
const repeats = Math.floor(positive("repeats"));
const cap = positive("cap");
const arms = JSON.parse(readFileSync(values.arms, "utf8")) as Arm[];
if (arms.length < 2 || new Set(arms.map((a) => a.name)).size !== arms.length) fail("the arms file must list at least two arms with different names");
const most = arms.length * repeats * cap;
if (positive("spend") < most) fail(`${arms.length} arms, ${repeats} times each, at $${cap} a run can cost $${most.toFixed(2)}. Pass --spend ${most.toFixed(2)} to agree to that, or lower --repeats or --cap.`);
if (existsSync(out) && readdirSync(out).length) fail(`${out} is not empty`);

const home = join(out, "home");
mkdirSync(home, { recursive: true });
const spec = JSON.parse(readFileSync(join(source, "program.json"), "utf8")) as Record<string, unknown> & { name: string; run?: object };
for (const [i, arm] of arms.entries()) {
  const dir = join(out, "programs", String(i + 1));
  cpSync(source, dir, { recursive: true });
  writeFileSync(join(dir, "program.json"), JSON.stringify({ ...spec, ...arm.program, name: `${spec.name}: ${arm.name}`, run: { ...spec.run, ...arm.run, ...SAME_FOR_ALL } }, null, 2));
}

const models = await loadModels();
const kernels = new KernelManager({
  bridgeUrl: "http://127.0.0.1:1",
  pidDir: join(home, "kernels"),
  session: (id) => {
    throw new Error(`session ${id} asked for a Python kernel, which a comparison does not run`);
  },
});
const pool = new PiManagerPool(models, kernels);
const swarm = createSwarmService(models, home, pool);
const owner = new CascadeConfigStore(join(KESTREL_HOME, "swarm", "cascade.json"));
if (owner.problem) fail(`your model settings could not be read: ${owner.problem}`);
const config = swarm.setCascade({ ...owner.get(), stagnationWaves: NEVER_ESCALATE, perRunCapUsd: cap, dailyCapUsd: most });
const tier = swarm.cascadeView().tiers?.[config.rules.explore];
const explore = [...(tier ? [`${tier.provider}/${tier.model}`] : []), ...config.explorers.map((e) => `${e.provider}/${e.model}`)];

const runs: ArmRun[] = [];
const save = (): string => {
  const about = { program: spec.name, explore, capUsd: cap, repeats, machine: `${cpus()[0]?.model ?? "unknown"}, ${process.platform}`, node: process.version, finishedAt: new Date().toISOString() };
  const text = summarize({ arms, runs, direction: spec.direction === "minimize" ? "minimize" : "maximize", unit: typeof spec.unit === "string" ? spec.unit : null, capUsd: cap, explore });
  writeFileSync(join(out, "results.json"), `${JSON.stringify({ about, arms, runs }, null, 2)}\n`);
  writeFileSync(join(out, "RESULTS.md"), text);
  return text;
};

let stopped = false;
process.once("SIGINT", () => {
  stopped = true;
  for (const id of swarm.activeRuns()) void swarm.stopRun(id);
});
try {
  for (let repeat = 1; repeat <= repeats && !stopped; repeat++) {
    // Each round starts with a different arm, so whatever drifts during the day does not always land on the same one.
    for (let k = 0; k < arms.length && !stopped; k++) {
      const i = (k + repeat - 1) % arms.length;
      const program = swarm.createProgram(join(out, "programs", String(i + 1)));
      const { id } = swarm.startRun(program.id, { runCapUsd: cap });
      const run = await swarm.whenStopped(id);
      if (stopped) break;
      if (run.stopReason === "error") throw new Error(`${arms[i].name}, repeat ${repeat}: ${run.stopDetail ?? "the run failed"}`);
      const curve = swarm.run(id).waves.flatMap(({ stats }) => (stats ? [{ spendUsd: stats.spendUsd ?? 0, tried: stats.coverage?.tried ?? 0, bestScore: stats.bestScore }] : []));
      runs.push({ arm: arms[i].name, repeat, runId: id, startScore: run.startScore, bestScore: run.bestScore, promotions: run.promotions, tried: run.coverage?.tried ?? 0, verified: run.coverage?.verified ?? 0, spendUsd: run.spendUsd, ms: (run.endedAt ?? run.startedAt) - run.startedAt, stopReason: run.stopReason ?? "error", curve });
      save();
      console.error(`${runs.length} of ${arms.length * repeats}: ${arms[i].name}, ${run.startScore} to ${run.bestScore} for $${run.spendUsd.toFixed(4)}`);
    }
  }
  if (runs.length) console.log(save());
  if (stopped) console.error(`stopped after ${runs.length} of ${arms.length * repeats} runs`);
} finally {
  await pool.disposeAll(INTERRUPTED);
  await swarm.shutdown();
}
process.exit(stopped ? 1 : 0);
