// U28: the workers of a wave are asked for different things. Each reads its own strategy, angle and goal in its prompt, and the
// brief stays on the trajectory's record.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Brief, STRATEGIES, type Trajectory } from "../../shared/swarm.js";
import { agentPrompt } from "../../server/swarm/agent-session.js";
import { BriefBook, briefText, goalFor } from "../../server/swarm/briefs.js";
import { ManualClock } from "../../server/swarm/clock.js";
import { FrontierArchive } from "../../server/swarm/frontier-archive.js";
import { SwarmService } from "../../server/swarm/index.js";
import type { ModelClient } from "../../server/swarm/model-cascade.js";
import { ProgramStore } from "../../server/swarm/program-store.js";
import { removeTree } from "../../server/swarm/sandbox.js";
import { type Leased, SwarmScheduler } from "../../server/swarm/scheduler.js";
import { parseProgramSpec, SpecError } from "../../server/swarm/spec.js";
import { TabuMemory } from "../../server/swarm/tabu-memory.js";
import { explorePrompt, PatchWorker } from "../../server/swarm/workers.js";
import { check, finish } from "./harness.js";
import { patchOf, slotOf, writeNumbersProgram } from "./swarm-fixture.js";

const tmp = mkdtempSync(join(tmpdir(), "kestrel-u28-"));
process.on("exit", () => removeTree(tmp));
const distinct = (xs: unknown[]) => new Set(xs.map((x) => JSON.stringify(x))).size === xs.length;

const ANGLES = ["the first number", "the second number", "the third number"];
const falling = { direction: "minimize" as const, minImprovement: 0.15, strategies: [...STRATEGIES], angles: [] as string[] };

console.log("== who gets which brief");
{
  const wave = (book: BriefBook, n: number, size: number) => Array.from({ length: size }, (_, i) => ({ island: i % 3, ...book.next(n, i % 3, 100) }));
  const plain = new BriefBook(falling);
  const waves = [1, 2, 3, 4].map((n) => wave(plain, n, 4));
  check("four workers in a wave get four different strategies, in every wave", waves.every((w) => distinct(w.map((b) => b.strategy))), waves);
  check("an island is asked for every strategy within a few waves", [0, 1, 2].every((i) => new Set(waves.flat().filter((b) => b.island === i).map((b) => b.strategy)).size === 4), waves);
  const angled = wave(new BriefBook({ ...falling, angles: ANGLES }), 1, 12);
  check("with three angles, all twelve pairs of strategy and angle are given out before one repeats", distinct(angled.map((b) => [b.strategy, b.angle])), angled);
  const single = new BriefBook(falling);
  const ones = [1, 2, 3, 4].map((n) => single.next(n, (n - 1) % 3, 100).strategy);
  check("waves of one worker walk through the strategies too", distinct(ones), ones);
  const narrow = wave(new BriefBook({ ...falling, strategies: ["refine"], angles: ANGLES }), 1, 3);
  check("a program can hold a wave to one strategy, and its angles still differ", narrow.every((b) => b.strategy === "refine") && distinct(narrow.map((b) => b.angle)), narrow);
}

console.log("== goals");
{
  const goals = STRATEGIES.map((s) => goalFor(falling, 100, s)!);
  check("a falling score is asked to fall by more for a bolder strategy", goals.join() === "75,35,65,50", goals);
  check("every goal clears the margin a promotion needs", goals.every((g) => 100 - g > 15));
  const bounded = { direction: "maximize" as const, target: 200, minImprovement: 0 };
  check("a target is aimed at in steps, and the boldest strategy is asked for all of it", STRATEGIES.map((s) => goalFor(bounded, 100, s)).join() === "120,200,140,170");
  check("no goal goes past the target, or is set once it is met", goalFor({ ...bounded, minImprovement: 0.9 }, 190, "refine") === 200 && goalFor(bounded, 200, "rethink") === undefined);
  check("a small step toward a target is still a promotion's worth", goalFor({ ...bounded, minImprovement: 0.3 }, 100, "refine")! > 130);
  check("a rising score with no target, which may have a ceiling, gets no goal", goalFor({ direction: "maximize", minImprovement: 0 }, 0.97, "rethink") === undefined);
  check("nor does a falling score already at or under zero, and none is ever asked to reach zero", goalFor(falling, 0, "refine") === undefined && goalFor(falling, -4, "refine") === undefined && goalFor({ ...falling, minImprovement: 1 }, 100, "rethink")! > 0);
}

console.log("== the program's say");
{
  const raw = { name: "n", objective: "o", direction: "minimize", rungs: [0, 1, 2].map(() => ({ command: ["{node}"] })) };
  const problems = (extra: object): string => {
    try {
      parseProgramSpec({ ...raw, ...extra });
      return "";
    } catch (err) {
      return err instanceof SpecError ? err.problems.join("; ") : String(err);
    }
  };
  const spec = parseProgramSpec(raw);
  check("a program that says nothing gets all four strategies and no angles", spec.strategies.join() === STRATEGIES.join() && spec.angles.length === 0);
  check("an unknown, repeated or empty strategy list is refused", [["guess"], ["refine", "refine"], []].every((strategies) => /strategies must list 1 to 4 different/.test(problems({ strategies }))), problems({ strategies: ["guess"] }));
  check("so is an angle that is blank, too long, or more than one line", [[" "], ["x".repeat(201)], ["a\nb"], "a"].every((angles) => /angles must list 1 to 16 different/.test(problems({ angles }))), problems({ angles: ["a\nb"] }));
}

console.log("== the lease");
{
  const store = new ProgramStore(join(tmp, "programs"));
  const { meta, spec } = store.create(writeNumbersProgram(join(tmp, "lease-src"), { direction: "minimize", angles: ANGLES }), 0);
  const clock = new ManualClock();
  const again: Leased[] = [];
  const archive = FrontierArchive.seed({ direction: "minimize", islands: 3, slotsPerIsland: 3, niches: [] }, { artifact: meta.seed, score: 40, metrics: {} }, () => {});
  const sched = new SwarmScheduler({ clock, archive, tabu: new TabuMemory({ direction: "minimize", ttlWaves: 3, maxEntries: 8 }), store, programId: meta.id, spec, islands: 3, leaseMs: 1000, maxAttempts: 2, rng: () => 0.5, emit: () => {}, onRegrant: (t) => again.push(t) });
  const first = sched.claim("run-b", 1, 0);
  const second = sched.claim("run-b", 1, 1);
  const [a, b] = [first, second].map((t) => sched.handoff(t));
  check("two workers of one wave read different prompts for the same parent", a.parent.id === b.parent.id && explorePrompt(a).replace(/w1-t\d/, "") !== explorePrompt(b).replace(/w1-t\d/, "") && !explorePrompt(a).includes(briefText(b.brief, "minimize")));
  check("the patch worker and the agent worker both read the whole brief", [explorePrompt(a), agentPrompt(a, 12)].every((p) => p.includes(briefText(a.brief, "minimize")) && p.includes(a.brief.angle!) && p.includes(`a verified score of ${a.brief.goal} or lower`)), explorePrompt(a));
  clock.advance(1001);
  check("a worker that takes over an expired lease gets the brief the first one had", again.length === 2 && JSON.stringify(again[0].brief) === JSON.stringify(first.brief), again);
  sched.shutdown("done");
}

console.log("== a whole run");
{
  const prompts = new Map<string, string>();
  const modelClient: ModelClient = {
    async complete(_tier, req) {
      const { wave, index } = slotOf(req.prompt);
      prompts.set(`${wave}.${index}`, req.prompt);
      return { text: patchOf(["a.txt", "b.txt", "c.txt"][index % 3], String(10 * wave + index)), inputTokens: 100, outputTokens: 50, costUsd: 0, model: "mock" };
    },
  };
  const svc = new SwarmService({ home: join(tmp, "svc"), modelClient, worker: (c) => new PatchWorker(c), jail: "auto", rng: () => 0.4 });
  const program = svc.createProgram(writeNumbersProgram(join(tmp, "svc-src"), { angles: ANGLES, target: 500 }));
  const run = await svc.whenStopped(svc.startRun(program.id, { waves: 2, waveSize: 4, concurrency: 2 }).id);
  const trajectories: Trajectory[] = svc.run(run.id).waves.flatMap((w) => w.trajectories);
  const briefOf = (t: Trajectory): Brief => t.brief!;
  check("every trajectory's record holds the brief its worker read, whatever became of it", trajectories.length === 8 && trajectories.every((t) => prompts.get(`${t.wave}.${t.index}`)!.includes(briefText(briefOf(t), "maximize"))), trajectories.map((t) => [t.status, t.brief]));
  check("no two workers of a wave were asked for the same thing", [1, 2].every((w) => distinct(trajectories.filter((t) => t.wave === w).map((t) => briefOf(t).strategy))));
  check("the event log carries it as well", svc.events(run.id).filter((e) => e.type === "trajectory-leased").every((e) => e.type === "trajectory-leased" && e.brief !== undefined));
  await svc.shutdown();
}
finish();
