// U31: `kestrel check`, the dry run of a program folder. It calls no model, says everything that is wrong with a verifier it can
// find by running it, and leaves nothing behind. The starter that `kestrel init` writes passes it. The command is run as a user runs
// it; the broken programs are checked in process.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkProgram, type ProgramCheck } from "../../server/swarm/program-check.js";
import { check, finish } from "./harness.js";
import { writeNumbersProgram } from "./swarm-fixture.js";

const KESTREL = fileURLToPath(new URL("../../bin/kestrel.mjs", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "kestrel-u31-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
// A temp folder of its own, so another check on this machine is not taken for something this one left behind.
process.env.TMPDIR = join(tmp, "tmp");
mkdirSync(process.env.TMPDIR);

// Run the way the docs install it: through a link, in a folder whose tsconfig.json is somebody else's.
const LINK = join(tmp, "kestrel");
symlinkSync(KESTREL, LINK);
writeFileSync(join(tmp, "tsconfig.json"), "{ not ours");

function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const child = spawn(LINK, args, { cwd: tmp, env: { ...process.env, KESTREL_HOME: join(tmp, "home"), ...env } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d));
    child.stderr.on("data", (d: Buffer) => (err += d));
    child.once("close", (code) => done({ code, out, err }));
  });
}

let made = 0;
/** The numbers program with some of its files replaced. */
function program(files: Record<string, string> = {}, spec: Record<string, unknown> = {}): string {
  const dir = join(tmp, `p${++made}`);
  mkdirSync(dir);
  writeNumbersProgram(dir, spec);
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
  return dir;
}
const rung = (result: string, prelude = "") => `const fs=require("fs");${prelude}console.log(JSON.stringify(${result}));`;
const says = (list: string[], pattern: RegExp) => list.some((line) => pattern.test(line));

console.log("== verifiers that are sound, and ones that are not");
const counter = join(tmp, "count.txt");
writeFileSync(counter, "0");
const next = `const n=Number(fs.readFileSync(${JSON.stringify(counter)},"utf8"))+1;fs.writeFileSync(${JSON.stringify(counter)},String(n));`;
const NOT_EMPTY = `const text=fs.readFileSync(process.env.KESTREL_CANDIDATE+"/a.txt","utf8");`;
const [sound, noisy, hollow, hollowWins, needsHoldout, seedFails, noScore, badSpec, noJson, noFolder] = await Promise.all([
  checkProgram(program({ "verifier/rung1.cjs": rung(`text.trim()?{pass:true,score:1}:{pass:false,note:"a.txt is empty"}`, NOT_EMPTY) })),
  // 100, 110, 100, 110: the unchanged seed moves by a tenth.
  checkProgram(program({ "verifier/rung2.cjs": rung("{pass:true,score:100+(n%2)*10}", next) }, { minImprovement: 0.02 })),
  checkProgram(program()),
  checkProgram(program({ "verifier/rung2.cjs": rung("{pass:true,score:text.length}", NOT_EMPTY), "seed/a.txt": "100\n" }, { direction: "minimize" })),
  checkProgram(program({ "verifier/rung0.cjs": rung("{pass:true,score:Number(limit)}", `const limit=fs.readFileSync(process.env.KESTREL_HOLDOUT+"/limit.txt","utf8");`) })),
  checkProgram(program({ "verifier/rung1.cjs": rung(`{pass:false,note:"expected 3 cases, got 0"}`) })),
  checkProgram(program({ "verifier/rung0.cjs": rung("{pass:true}"), "verifier/rung2.cjs": rung("{pass:true}") })),
  checkProgram(program({}, { direction: "up", rungs: [] })),
  checkProgram(program({ "program.json": "{ nope" })),
  checkProgram(join(tmp, "missing")),
]);
const brief = (c: ProgramCheck) => ({ ok: c.ok, problems: c.problems, warnings: c.warnings, noise: c.noise });

check("a sound program is ready: three rungs passed, six readings, no noise, nothing to say", sound.ok && sound.name === "Numbers" && sound.rungs.length === 3 && sound.rungs.every((r) => r.pass) && sound.readings.length === 6 && sound.noise === 0 && !sound.problems.length && !sound.warnings.length, brief(sound));
check("a score that moves more than minImprovement on its own is a problem, with a margin that would hold", !noisy.ok && Math.abs(noisy.noise! - 0.1) < 1e-9 && says(noisy.problems, /10% better than itself.*minImprovement is 2%.*0\.2 or more/), brief(noisy));
check("a verifier that passes an empty candidate gets a warning when the score is no better", hollow.ok && says(hollow.warnings, /every file empty passes all three rungs, scoring 0/), brief(hollow));
check("and a problem when a run would promote it", !hollowWins.ok && says(hollowWins.problems, /every file empty passes all three rungs and scores 0 against the seed's 4/), brief(hollowWins));
check("a rung 0 that reads the holdout is pointed out, because an agent worker's own check runs without it", says(needsHoldout.warnings, /rung 0 needs the holdout/), brief(needsHoldout));
check("a seed that fails a rung is a problem that carries the verifier's own words, and nothing is measured after it", !seedFails.ok && seedFails.rungs.length === 2 && !seedFails.readings.length && says(seedFails.problems, /the seed fails rung 1: expected 3 cases, got 0/), brief(seedFails));
check("a top rung with no score is a problem", !noScore.ok && says(noScore.problems, /rung 2 passes but prints no score/), brief(noScore));
check("every mistake in program.json is listed at once", !badSpec.ok && badSpec.name === null && says(badSpec.problems, /direction must be/) && says(badSpec.problems, /rungs must list exactly three/), brief(badSpec));
check("a program.json that is not JSON, and a folder that is not there, are problems and not crashes", !noJson.ok && noJson.problems.length === 1 && !noFolder.ok && noFolder.problems.length === 1, { noJson: brief(noJson), noFolder: brief(noFolder) });

console.log("== the command");
const leftovers = () => readdirSync(tmpdir()).filter((f) => f.startsWith("kestrel-check-"));
const good = program();
const [text, json, bad, unknown, bare, help] = await Promise.all([cli(["check", good]), cli(["check", good, "--json"]), cli(["check", join(tmp, "missing")]), cli(["frobnicate"]), cli(["check"]), cli([])]);
check("it prints a report a person can read and exits 0", text.code === 0 && /^Numbers\n {2}rung 0 {2}pass {2}score 0 /.test(text.out) && /Ready to run\.\n$/.test(text.out), text);
const parsed = JSON.parse(json.out) as ProgramCheck;
check("with --json stdout is one JSON value and progress stays on stderr", json.code === 0 && parsed.ok && parsed.rungs.length === 3 && /checking rung 0 on the seed/.test(json.err), json);
check("a program that is not ready exits 1", bad.code === 1 && /problem: /.test(bad.out), bad);
check("a wrong command exits 2 and says what to type", unknown.code === 2 && /Try: .*\bcheck\b/.test(unknown.err) && bare.code === 2 && /usage: kestrel check <folder>/.test(bare.err), { unknown, bare });
check("with no arguments it lists its commands", help.code === 0 && /kestrel check <folder>/.test(help.out), help);

console.log("== the starter program");
const begun = await cli(["init", "mine"]);
const [ready, again] = await Promise.all([cli(["check", "mine", "--json"]), cli(["init", "mine"])]);
const starter = JSON.parse(ready.out) as ProgramCheck;
check("init writes a program that is ready as it is, with nothing to fix or to warn about", begun.code === 0 && /kestrel check/.test(begun.out) && ready.code === 0 && !starter.problems.length && !starter.warnings.length && starter.noise! < starter.minImprovement! / 2, { begun, starter });
check("init never writes into a folder that has something in it", again.code === 1 && /is not empty/.test(again.err), again);
check("no temporary folder is left behind and Kestrel's home is never created", leftovers().length === 0 && !readdirSync(tmp).includes("home"), leftovers());

await finish();
