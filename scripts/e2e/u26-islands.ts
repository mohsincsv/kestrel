// U26: islands hold their own verified designs. A sound candidate that trails the head keeps a place where later workers can
// build on it, a better candidate is not lost to a file conflict, and nothing about beating the head got easier.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SwarmEventInput } from "../../shared/swarm.js";
import { changedPaths, diffTrees, fingerprint } from "../../server/swarm/change-set.js";
import { FrontierArchive } from "../../server/swarm/frontier-archive.js";
import { SwarmService } from "../../server/swarm/index.js";
import type { ModelClient } from "../../server/swarm/model-cascade.js";
import { ProgramStore } from "../../server/swarm/program-store.js";
import { PromotionQueue, type Winner } from "../../server/swarm/promotion-queue.js";
import { removeTree } from "../../server/swarm/sandbox.js";
import { TabuMemory } from "../../server/swarm/tabu-memory.js";
import { VerifierGate } from "../../server/swarm/verifier-gate.js";
import { PatchWorker } from "../../server/swarm/workers.js";
import { check, finish } from "./harness.js";
import { patchOf, slotOf, writeNumbersProgram } from "./swarm-fixture.js";

const JAIL_CLI = fileURLToPath(new URL("../../server/swarm/jail-cli.ts", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "kestrel-u26-"));
process.on("exit", () => removeTree(tmp));

let seq = 0;
function fixture(spec: Record<string, unknown> = {}) {
  const home = join(tmp, `home-${++seq}`);
  const store = new ProgramStore(join(home, "programs"));
  const created = store.create(writeNumbersProgram(join(tmp, `src-${seq}`), spec), 0);
  const { meta } = created;
  const events: SwarmEventInput[] = [];
  const emit = (e: SwarmEventInput) => void events.push(e);
  const gate = new VerifierGate({ programId: meta.id, store, paths: store.paths(meta.id), spec: created.spec, eta: 3, concurrency: 2, jailCli: JAIL_CLI, denyPaths: [home], emit });
  const tabu = new TabuMemory({ direction: "maximize", ttlWaves: 5, maxEntries: 10 });
  tabu.beginWave(1);
  const archive = FrontierArchive.seed({ direction: "maximize", islands: 3, slotsPerIsland: 3, niches: created.spec.niches }, { artifact: meta.seed, score: 0, metrics: { a: 0, b: 0, c: 0 } }, () => {});
  const queue = new PromotionQueue({ runId: "run-q", programId: meta.id, spec: created.spec, store, archive, gate, tabu, emit });
  /** A verified winner on `island` that writes `edit` over `parent`. */
  const winner = (id: string, island: number, edit: Record<string, string>, score: number, parent = meta.seed): Winner => {
    const from = store.files(meta.id, parent.id);
    const next = new Map([...from, ...Object.entries(edit).map(([k, v]) => [k, Buffer.from(v)] as const)]);
    const changes = diffTrees(from, next);
    return { trajectoryId: id, wave: 1, island, parent, candidate: store.putFiles(meta.id, next), score, metrics: { c: score }, changedPaths: changedPaths(changes), fingerprint: fingerprint(changes), verified: true, kind: "winner" };
  };
  return { store, meta, archive, queue, gate, tabu, events, emit, winner };
}

console.log("== a design that trails the head");
{
  const { archive, queue, winner, events } = fixture();
  await queue.submit(winner("lead", 0, { "c.txt": "50\n" }, 50));
  const behind = winner("behind", 1, { "c.txt": "20\n" }, 20);
  const out = await queue.submit(behind);
  const island = archive.snapshot().islands[1];
  check("it is not promoted, and the head does not move", out.status === "rejected" && out.reason === "merge-conflict" && archive.head.score === 50, out);
  check("it leads its own island, with its line and score on record", out.status === "rejected" && out.kept === true && island.elites[0].artifact.id === behind.candidate.id && island.elites[0].score === 20 && island.elites[0].parent === behind.parent.id, island);
  check("the other islands are untouched", archive.snapshot().islands[2].elites.length === 1 && archive.snapshot().islands[0].elites[0].score === 50);
  check("the stream says it was kept", events.some((e) => e.type === "elite-kept" && e.trajectoryId === "behind" && e.island === 1 && e.score === 20));
  check("a later worker on that island is given it to build on", archive.selectParent(1, () => 0).artifact.id === behind.candidate.id);
  await queue.submit(winner("b1", 1, { "c.txt": "21\n" }, 21));
  await queue.submit(winner("b2", 1, { "c.txt": "22\n" }, 22));
  const epoch = archive.epoch;
  const worse = await queue.submit(winner("worse", 1, { "c.txt": "3\n" }, 3));
  check("a full island turns away a design worse than all of its own, and writes nothing", worse.status === "rejected" && !worse.kept && archive.epoch === epoch && archive.snapshot().islands[1].elites.map((e) => e.score).join() === "22,21,20", archive.snapshot().islands[1].elites);
}

console.log("== near copies and niches");
{
  const { archive, queue, winner, gate } = fixture({ niches: [{ metric: "c", min: 0, max: 60, bins: 6 }], minImprovement: 0.1 });
  await queue.submit(winner("lead", 0, { "c.txt": "50\n" }, 50));
  const own = winner("own", 1, { "c.txt": "20\n" }, 20);
  await queue.submit(own);
  const ranked = () => archive.snapshot().islands[1].elites.map((e) => e.score).join();
  const epoch = archive.epoch;
  const copy = await queue.submit(winner("copy", 1, { "notes.txt": "a comment\n" }, 20, own.candidate));
  check("a copy of its parent takes no place, even while the island has room", copy.status === "rejected" && !copy.kept && archive.epoch === epoch, copy);
  const inch = await queue.submit(winner("inch", 1, { "c.txt": "21\n" }, 21, own.candidate));
  check("one inside the margin of its parent is not ranked either: it can only take over its parent's niche cell", inch.status === "rejected" && ranked() === "20,0", { inch, ranked: ranked() });
  const other = await queue.submit(winner("other", 1, { "c.txt": "15\n" }, 15, own.candidate));
  const island = archive.snapshot().islands[1];
  check("one that scores under its parent in a niche nobody holds fills that cell, and is not ranked", other.status === "rejected" && other.kept === true && ranked() === "20,0" && island.niches.map((n) => n.elite.score).join() === "0,21,15", island);
  const head = archive.head;
  const onHead = await queue.submit(winner("copy-of-head", 0, { "notes.txt": "another comment\n" }, 70, head.artifact));
  check("a copy of the head is held to the head's reading taken beside it, whatever its wave score said", onHead.status === "rejected" && onHead.reason === "no-improvement" && !onHead.kept && archive.head.artifact.id === head.artifact.id && gate.reverifications[2] > 0, onHead);
}

console.log("== a better design that conflicts with the head");
{
  const { store, meta, archive, queue, winner, events, gate, tabu } = fixture();
  await queue.submit(winner("lead", 0, { "c.txt": "50\n" }, 50));
  const better = winner("better", 1, { "c.txt": "80\n" }, 80);
  const out = await queue.submit(better);
  check("it is measured beside the head as it stands, and takes its place", out.status === "promoted" && archive.head.artifact.id === better.candidate.id && archive.head.score === 80 && events.some((e) => e.type === "promoted" && e.trajectoryId === "better" && e.whole === true), out);
  const held = winner("held", 2, { "a.txt": "0\n", "b.txt": "95\n" }, 95);
  await queue.submit(winner("both", 0, { "a.txt": "90\n", "c.txt": "0\n" }, 90, archive.head.artifact));
  const second = await queue.submit(held);
  check("one whose merge scores worse than the head is also tried as it stands", second.status === "promoted" && archive.head.score === 95 && store.files(meta.id, archive.head.artifact.id).get("a.txt")!.toString() === "0\n" && !tabu.has(held.fingerprint), { second, head: archive.head });
  const before = gate.reverifications[2];
  const lied = await queue.submit(winner("lied", 1, { "b.txt": "10\n" }, 999));
  check("a wave score that says better buys readings and nothing else: fresh ones decide", lied.status === "rejected" && archive.head.score === 95 && gate.reverifications[2] > before, lied);
  check("a kept design is recorded at its fresh score, not at the one it came with", lied.status === "rejected" && lied.kept === true && archive.snapshot().islands[1].elites.some((e) => e.score === 10) && !archive.snapshot().islands[1].elites.some((e) => e.score === 999), archive.snapshot().islands[1].elites);
}

console.log("== what never gets a place");
{
  const { archive, queue, winner, tabu } = fixture();
  const broken = winner("broken", 1, { "a.txt": "600\n" }, 600);
  const out = await queue.submit(broken);
  check("a candidate that fails its fresh readings is not kept", out.status === "rejected" && out.reason === "post-merge-failed" && !out.kept && archive.snapshot().islands[1].elites.length === 1 && tabu.has(broken.fingerprint), out);
  await queue.submit(winner("lead", 0, { "c.txt": "50\n", "b.txt": "1\n" }, 51));
  const inside = await queue.submit(winner("inside", 1, { "b.txt": "1\n" }, 1));
  check("nor is one the head already contains", inside.status === "rejected" && inside.reason === "no-improvement" && !inside.kept, inside);
  const synthesis = await queue.submit({ ...winner("syn", 2, { "c.txt": "7\n" }, 7), verified: false, kind: "synthesis" });
  check("nor a combined change nobody verified on its own", synthesis.status === "rejected" && !synthesis.kept && archive.snapshot().islands[2].elites.length === 1, synthesis);
}

console.log("== ranking inside an island");
{
  const { meta, store, gate, winner } = fixture();
  gate.beginWave();
  const go = (id: string, island: number, c: number) => {
    const w = winner(id, island, { "c.txt": `${c}\n` }, c);
    return gate.evaluate({ trajectoryId: id, island, parent: meta.seed, artifact: w.candidate, changedPaths: w.changedPaths, fingerprint: w.fingerprint });
  };
  // The strong one goes first, because halving lets through whichever arrives first.
  const strong = await go("strong", 0, 90);
  const waiting = go("mid", 0, 80);
  const trailing = await go("trailing", 1, 5);
  await gate.endWave();
  const mid = await waiting;
  check("a trailing island's best is judged in full, though another island's workers all score higher", strong.kind === "passed" && trailing.kind === "passed" && trailing.score === 5, trailing);
  check("halving still cuts inside an island", mid.kind === "pruned" && mid.reason === "asha-halved", mid);
  check("artifacts exist for all of them", store.files(meta.id, meta.seed.id).size === 3);
}

console.log("== every island gets its turn");
{
  const svc = new SwarmService({ home: join(tmp, "turns"), modelClient: { complete: async () => ({ text: "nothing to change", inputTokens: 10, outputTokens: 5, costUsd: 0, model: "mock" }) }, worker: (c) => new PatchWorker(c), jail: "auto", rng: () => 0.5 });
  const program = svc.createProgram(writeNumbersProgram(join(tmp, "turns-src")));
  const islandsOf = async (settings: Record<string, number>) => svc.run((await svc.whenStopped(svc.startRun(program.id, settings).id)).id).waves.map((w) => w.trajectories.map((t) => t.island).join("")).join("|");
  const small = await islandsOf({ waves: 3, waveSize: 1 });
  const uneven = await islandsOf({ waves: 3, waveSize: 4, concurrency: 2 });
  check("waves of one worker still reach all three islands", small === "0|1|2", small);
  check("waves of four on three islands share the extra worker round", uneven === "0120|1201|2012", uneven);
  await svc.shutdown();
}

console.log("== a whole run");
{
  const parents: string[] = [];
  const modelClient: ModelClient = {
    async complete(_tier, req) {
      const { wave, index } = slotOf(req.prompt);
      if (wave === 2 && index === 1) parents.push(req.prompt);
      return { text: patchOf("c.txt", String([50, 20, 10][index] + wave)), inputTokens: 100, outputTokens: 50, costUsd: 0, model: "mock" };
    },
  };
  const svc = new SwarmService({ home: join(tmp, "svc"), modelClient, worker: (c) => new PatchWorker(c), jail: "auto", rng: () => 0.4 });
  const program = svc.createProgram(writeNumbersProgram(join(tmp, "svc-src"), { niches: [{ metric: "c", min: 0, max: 60, bins: 6 }] }));
  const run = await svc.whenStopped(svc.startRun(program.id, { waves: 2, waveSize: 3, concurrency: 1, migrateEvery: 50, cullEvery: 50 }).id);
  const detail = svc.run(run.id);
  const islands = svc.program(program.id).frontier!.islands;
  check("each island ends the run on its own best design", islands.map((i) => i.elites[0].score).join() === "52,22,12", islands.map((i) => i.elites.map((e) => e.score)));
  check("the second wave's worker on island 2 built on that island's design and was told its score", parents.length === 1 && parents[0].includes("scores 21") && /=== c\.txt ===\n21/.test(parents[0]), parents[0]?.slice(0, 400));
  check("the record marks what was kept", detail.waves[0].stats!.kept === 2 && detail.waves[0].trajectories.filter((t) => t.status === "rejected" && t.kept).length === 2, detail.waves[0].stats);
  check("islands that differ fill more of the niche grid than the head's line does", run.coverage!.niches!.filled >= 4 && run.promotions === 2, run.coverage);
  await svc.shutdown();
}
finish();
