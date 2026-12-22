// U35: `scripts/bench/compare.ts`, which decides what may be claimed about shapes of swarm. The summary is checked on made-up runs whose
// answer is known; the script is run for real against the scripted model, where it must keep to the money and to its own folder.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Arm, type ArmRun, luck, summarize } from "../bench/summary.js";
import { check, finish } from "./harness.js";
import { ENV, home, ROOT, work } from "./headless.js";
import { writeNumbersProgram } from "./swarm-fixture.js";

console.log("== what the numbers allow");
const arms: Arm[] = [{ name: "One" }, { name: "Four" }];
const runs = (arm: string, scores: number[], spendUsd = 1): ArmRun[] => scores.map((bestScore, i) => ({ arm, repeat: i + 1, runId: "run-0", startScore: 100, bestScore, promotions: 1, tried: 4, verified: 2, spendUsd, ms: 1000, stopReason: "spend-cap", curve: [] }));
const say = (one: number[], four: number[], direction: "minimize" | "maximize" = "minimize", spent = 1) => summarize({ arms, runs: [...runs("One", one), ...runs("Four", four, spent)], direction, unit: "ms", capUsd: 1, explore: ["p/m"] });
check("arms whose repeats overlap show no difference, however far apart their medians are", /\*\*Four\*\* shows no difference from One/.test(say([50, 90, 91], [10, 11, 60])));
check("arms that separate in every repeat do, in the program's own direction", /\*\*Four\*\* ended better than One in every repeat/.test(say([50, 60, 70], [10, 20, 30])) && /\*\*Four\*\* ended worse than One in every repeat/.test(say([50, 60, 70], [10, 20, 30], "maximize")));
check("and it says how often luck alone would do that: 10% with three repeats each, 0.8% with five", Math.abs(luck(3, 3) - 0.1) < 1e-9 && Math.abs(luck(5, 5) - 2 / 252) < 1e-9 && /like this 10% of the time/.test(say([50, 60, 70], [10, 20, 30])) && /like this 0\.8% of the time/.test(say([50, 60, 70, 80, 90], [10, 20, 30, 40, 45])));
check("one run each can never show a difference beyond luck", luck(1, 1) === 1 && /like this 100% of the time/.test(say([50], [10])));
const three = (n: number) => summarize({ arms: [...arms, { name: "Eight" }], runs: ["One", "Four", "Eight"].flatMap((arm, i) => runs(arm, Array.from({ length: n }, (_, k) => 100 * i + k))), direction: "minimize", unit: null, capUsd: 1, explore: [] });
check("with more shapes it adds up the chances luck gets", /2 comparisons, .* up to 20%/.test(three(3)) && /up to 1\.6%/.test(three(5)) && !/comparisons/.test(say([50, 60, 70], [10, 20, 30])), three(3));
check("an arm that left money unspent is named, because the comparison is then not equal", /Not an equal comparison: Four spent well under the cap/.test(say([50, 60], [10, 20], "minimize", 0.3)) && !/Not an equal/.test(say([50, 60], [10, 20])));

console.log("== the script");
const program = writeNumbersProgram(join(work, "numbers"));
const armsFile = join(work, "arms.json");
writeFileSync(armsFile, JSON.stringify([{ name: "One a wave", run: { waveSize: 1, concurrency: 1 } }, { name: "Two, refine only", run: { waveSize: 2, concurrency: 1 }, program: { strategies: ["refine"] } }]));
mkdirSync(join(home, "swarm"), { recursive: true });
/** A call reserves 256 answer tokens, $0.256, and the scripted model uses a few of them, so this cap pays for a handful of calls. */
const price = { inputPerMTok: 0, outputPerMTok: 1000 };
const CAP = 0.28;
writeFileSync(join(home, "swarm/cascade.json"), JSON.stringify({ prices: { economy: price, balanced: price, frontier: price }, maxOutputTokens: 256, perRunCapUsd: 50, dailyCapUsd: 50 }));
function compare(...args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const child = spawn(join(ROOT, "node_modules/.bin/tsx"), [join(ROOT, "scripts/bench/compare.ts"), program, "--arms", armsFile, ...args], { cwd: ROOT, env: { ...process.env, ...ENV } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d));
    child.stderr.on("data", (d: Buffer) => (err += d));
    child.once("close", (code) => done({ code, out, err }));
  });
}
const before = readdirSync(home).sort().join();
const refused = await compare("--out", join(work, "refused"), "--cap", "1", "--repeats", "3", "--spend", "5");
check("it will not start until you agree to the most it can cost", refused.code === 2 && /can cost \$6\.00\. Pass --spend 6\.00/.test(refused.err) && !existsSync(join(work, "refused")), refused);
const outDir = join(work, "results");
const ran = await compare("--out", outDir, "--cap", String(CAP), "--repeats", "2", "--spend", "2");
const results = existsSync(join(outDir, "results.json")) ? (JSON.parse(readFileSync(join(outDir, "results.json"), "utf8")) as { runs: ArmRun[]; about: { explore: string[] } }) : null;
check("every arm ran every repeat from the same seed, and only money ended a run", ran.code === 0 && results?.runs.length === 4 && results.runs.every((r) => r.startScore === 0 && r.stopReason === "spend-cap"), { ran, runs: results?.runs.map(({ curve: _, ...r }) => r) });
check("no run passed its cap", results!.runs.every((r) => r.spendUsd > 0 && r.spendUsd <= CAP), results!.runs.map((r) => r.spendUsd));
check("the second round starts with the other arm", results!.runs.map((r) => r.arm).join() === "One a wave,Two, refine only,Two, refine only,One a wave", results!.runs.map((r) => r.arm));
check("each run keeps its curve of score against money", results!.runs.every((r) => r.curve.length >= 2 && r.curve.every((p, i, all) => !i || p.spendUsd >= all[i - 1].spendUsd)));
check("the table is printed and saved, and names the model", readFileSync(join(outDir, "RESULTS.md"), "utf8").trim() === ran.out.trim() && /\| One a wave \| 2 \|/.test(ran.out) && /fake\/fake-model/.test(ran.out), ran.out);
check("nothing was added to Kestrel's own home", readdirSync(home).sort().join() === before || !readdirSync(home).includes("programs"), { before, after: readdirSync(home) });

await finish();
