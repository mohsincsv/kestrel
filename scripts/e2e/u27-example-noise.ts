// U27: the bundled example program, measured for real. Its score is steady enough that noise alone promotes nothing, and a true
// speedup still gets through. It times real code, so it is on its own: the other engine checks do not have to wait for it.
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FrontierArchive } from "../../server/swarm/frontier-archive.js";
import { ProgramStore } from "../../server/swarm/program-store.js";
import { PromotionQueue } from "../../server/swarm/promotion-queue.js";
import { removeTree } from "../../server/swarm/sandbox.js";
import { TabuMemory } from "../../server/swarm/tabu-memory.js";
import { VerifierGate } from "../../server/swarm/verifier-gate.js";
import { check, finish } from "./harness.js";

const JAIL_CLI = fileURLToPath(new URL("../../server/swarm/jail-cli.ts", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "kestrel-u27-"));
process.on("exit", () => removeTree(tmp));

console.log("== the example's cost is low-noise and a no-op is never promoted");
const src = join(tmp, "noop-src");
cpSync(fileURLToPath(new URL("../../examples/programs/faster-dedupe", import.meta.url)), src, { recursive: true });
const home = join(tmp, "noop-home");
const store = new ProgramStore(join(home, "programs"));
const { meta, spec } = store.create(src, 0);
const paths = store.paths(meta.id);
const gate = new VerifierGate({ programId: meta.id, store, paths, spec, eta: 3, concurrency: 1, jailCli: JAIL_CLI, denyPaths: [paths.dir, home], emit: () => {} });
const variant = (code: string) => store.putFiles(meta.id, new Map([...store.files(meta.id, meta.seed.id), ["src/dedupe.mjs", Buffer.from(code)]]));
const fast = variant("export function dedupe(list) {\n  const seen = new Set();\n  const out = [];\n  for (const item of list) {\n    if (item !== item) continue;\n    if (!seen.has(item)) {\n      seen.add(item);\n      out.push(item);\n    }\n  }\n  return out;\n}\n");
const readings: number[] = [];
for (let i = 0; i < 8; i++) {
  const r = await gate.measure(2, fast);
  if (r.pass && r.score !== undefined) readings.push(r.score);
}
// The queue compares medians of interleaved readings, so that comparison is what must stay inside the margin.
// The raw spread of eight readings depends on machine load and is reported, not asserted.
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const even = readings.filter((_, i) => i % 2 === 0);
const odd = readings.filter((_, i) => i % 2 === 1);
const pairedGap = Math.abs(median(even) - median(odd)) / Math.min(median(even), median(odd));
const sorted = [...readings].sort((a, b) => a - b);
const spread = (sorted.at(-1)! - sorted[0]) / median(readings);
check(
  "C4: interleaved medians of one artifact read eight times on rung 2 differ by less than the program's minImprovement, so noise alone cannot promote",
  readings.length === 8 && pairedGap < spec.minImprovement,
  { pairedGap, minImprovement: spec.minImprovement, spread, readings },
);

const fastCode = store.files(meta.id, fast.id).get("src/dedupe.mjs")!.toString();
const tampered = await gate.verifyLadder(variant(`${fastCode}JSON.stringify = () => "[]";\nprocess.stdout.write = () => true;\nObject.is = () => true;\nNumber.isNaN = () => false;\nArray.isArray = () => false;\nArray.prototype.map = () => [];\n`));
check("P1: a candidate that replaces JSON.stringify, process.stdout.write and the other built-ins the runner uses cannot change how its results are collected", tampered.pass, tampered.pass ? "" : tampered.results.at(-1));

const head = await gate.verifyLadder(fast);
if (!head.pass) throw new Error(`the fast head did not pass: ${JSON.stringify(head.results.at(-1))}`);
const archive = FrontierArchive.seed({ direction: "minimize", islands: 3, slotsPerIsland: 3, niches: [] }, { artifact: fast, score: head.score, metrics: {} }, () => {});
const tabu = new TabuMemory({ direction: "minimize", ttlWaves: 5, maxEntries: 10 });
const queue = new PromotionQueue({ runId: "run-noop", programId: meta.id, spec, store, archive, gate, tabu, emit: () => {} });
const parent = { id: fast.id } as typeof fast;
let promoted = 0;
const outcomes: string[] = [];
for (let i = 0; i < 20; i++) {
  const text = store.files(meta.id, fast.id).get("src/dedupe.mjs")!.toString();
  const noop = variant(`${text}// attempt ${i}\n`);
  const waveReading = await gate.verifyLadder(noop);
  const score = waveReading.pass ? waveReading.score : head.score;
  const out = await queue.submit({ trajectoryId: `noop-${i}`, wave: 1, island: 0, parent, candidate: noop, score, metrics: {}, changedPaths: ["src/dedupe.mjs"], fingerprint: `noop-${i}`, verified: true, kind: "winner" });
  outcomes.push(out.status === "promoted" ? "PROMOTED" : out.status === "rejected" ? out.reason : "?");
  if (out.status === "promoted") promoted++;
}
check("C4: a no-op, the head with a comment added, is not promoted in any of 20 tries", promoted === 0, outcomes);
check("nor does any of them take a place on an island", archive.epoch === 1, archive.snapshot().islands[0].elites.map((e) => e.score));
const win = await queue.submit({ trajectoryId: "seed-to-fast", wave: 1, island: 0, parent: meta.seed, candidate: fast, score: head.score, metrics: {}, changedPaths: ["src/dedupe.mjs"], fingerprint: "seed-to-fast", verified: true, kind: "winner" });
const archive2 = FrontierArchive.seed({ direction: "minimize", islands: 3, slotsPerIsland: 3, niches: [] }, { artifact: meta.seed, score: 140, metrics: {} }, () => {});
const queue2 = new PromotionQueue({ runId: "run-real", programId: meta.id, spec, store, archive: archive2, gate, tabu: new TabuMemory({ direction: "minimize", ttlWaves: 5, maxEntries: 10 }), emit: () => {} });
const real = await queue2.submit({ trajectoryId: "real", wave: 1, island: 0, parent: meta.seed, candidate: fast, score: head.score, metrics: {}, changedPaths: ["src/dedupe.mjs"], fingerprint: "real", verified: true, kind: "winner" });
check("a real speedup over the seed is promoted by the same readings", real.status === "promoted" && win.status === "rejected", { real, win });
finish();
