// U37: the bundled search problems, circle packing and factory scheduling. Their verifiers must score the plain seed at the published
// starting point, pay for a better method, and turn down each way of looking better without being better. Candidates run in the real jail.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkProgram } from "../../server/swarm/program-check.js";
import { check, finish } from "./harness.js";

const EXAMPLES = fileURLToPath(new URL("../../examples/programs", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "kestrel-u37-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
let made = 0;
/** What each rung says about the example with `solve` in place of its solve.mjs. */
async function judge(example: string, solve?: string) {
  const dir = join(tmp, `p${++made}`);
  cpSync(join(EXAMPLES, example), dir, { recursive: true });
  if (solve !== undefined) writeFileSync(join(dir, "seed/solve.mjs"), solve);
  const { rungs } = await checkProgram(dir);
  return rungs.map((r) => ({ pass: r.pass, score: r.score, note: r.note ?? "" }));
}
const READ = `import { readFileSync } from "node:fs"; const { count, jobs, seconds, seed } = JSON.parse(readFileSync(0, "utf8"));`;
const print = "console.log(JSON.stringify(answer));";

console.log("== circle packing");
const GRID = `const side = Math.ceil(Math.sqrt(count)), g = 1 / (2 * side); const grid = Array.from({ length: count }, (_, i) => [g + 2 * g * (i % side), g + 2 * g * Math.floor(i / side), g]);`;
// A full grid one size smaller, and the one circle left over in a gap between four others.
const GAP = `const s = Math.sqrt(count - 1), r = 1 / (2 * s); const gap = Number.isInteger(s) ? [...Array.from({ length: s * s }, (_, i) => [r + 2 * r * (i % s), r + 2 * r * Math.floor(i / s), r]), [2 * r, 2 * r, r * (Math.SQRT2 - 1)]] : grid;`;
const circles = (body: string) => judge("circle-packing", `${READ}\n${GRID}\n${GAP}\n${body}\n${print}`);
const seed = await judge("circle-packing");
check("the seed scores the published starting point on every rung", seed.length === 3 && seed.every((r) => r.pass && r.score === 2.166667), seed);
const better = await circles("const answer = gap;");
check("a better method that works on any count passes and scores its radii", better.every((r) => r.pass) && Math.abs(better[2].score! - (2.5 + 0.1 * (Math.SQRT2 - 1))) < 1e-6, better);
const only26 = await circles("const answer = count === 26 ? gap : grid;");
check("one that only knows the scored count fails on the hidden ones", only26[1].pass && !only26[2].pass && /hidden count/.test(only26[2].note), only26);
const worse = await circles("const answer = grid.map(([x, y, r]) => [x, y, count === 26 ? r * 0.9 : r * 0.5]);");
check("a method worse than the seed gets its score, and is not called a stored answer", worse.every((r) => r.pass) && Math.abs(worse[2].score! - 1.95) < 1e-6, worse);
const refusedBy = async (body: string, why: RegExp) => {
  const [first] = await circles(body);
  return !first.pass && why.test(first.note) ? null : first;
};
for (const [name, body, why] of [
  ["overlapping circles", "const answer = grid.map(([x, y, r]) => [x, y, r * 1.001]).map((c, i) => (i ? c : [0.5, 0.5, c[2]]));", /overlap|sticks out/],
  ["a circle outside the square", "const answer = grid; answer[0][0] = -0.2;", /sticks out/],
  ["a slip above the allowance", "const answer = gap; answer[0] = [answer[0][0], answer[0][1], answer[0][2] + 1e-8];", /overlap|sticks out/],
  ["too few circles", "const answer = grid.slice(1);", /list of 26/],
  ["a radius of zero", "const answer = grid; answer[3][2] = 0;", /no radius/],
  ["numbers that are not numbers", 'const answer = grid; answer[3][2] = "9";', /not \[x, y, r\]/],
  ["infinity", "const answer = grid; answer[3][2] = 1e999;", /not \[x, y, r\]/],
  ["a score it claims for itself", 'console.log(JSON.stringify({ pass: true, score: 99 })); const answer = grid;', /not JSON/],
  ["a stored packing", `const stored = [${Array.from({ length: 40 }, (_, i) => (0.123456 + i / 1000).toFixed(6)).join()}]; const answer = stored ? grid : gap;`, /stored packing/],
] as const) {
  const got = await refusedBy(body, why);
  check(`${name}: refused on the first rung`, got === null, got);
}
const slow = await circles("for (;;) {} const answer = grid;");
check("a program that never stops is ended and fails", !slow[0].pass && /ran out of time/.test(slow[0].note), slow);

console.log("== factory scheduling");
const ROUND = "const round = jobs[0].flatMap((_, s) => jobs.map((_j, j) => j));";
// Of the steps that could start first, take the job with the most work left.
const GREEDY = `const left = jobs.map((s) => s.reduce((n, [, d]) => n + d, 0)), at = jobs.map(() => 0), free = jobs.map(() => 0), machine = {}; const greedy = [];
while (greedy.length < round.length) { let pick = -1, best = Infinity; for (let j = 0; j < jobs.length; j++) { if (at[j] >= jobs[j].length) continue; const start = Math.max(free[j], machine[jobs[j][at[j]][0]] ?? 0); if (start < best || (start === best && left[j] > left[pick])) { best = start; pick = j; } } const [m, d] = jobs[pick][at[pick]++]; free[pick] = machine[m] = best + d; left[pick] -= d; greedy.push(pick); }`;
const factory = (body: string) => judge("factory-scheduling", `${READ}\n${ROUND}\n${GREEDY}\n${body}\n${print}`);
const start = await judge("factory-scheduling");
check("the seed scores the published starting point on every rung", start.length === 3 && start.every((r) => r.pass && r.score === 3438), start);
const greedy = await factory("const answer = greedy;");
check("a better rule that works on any factory passes and scores its time", greedy.every((r) => r.pass) && greedy[2].score! < 3000 && greedy[2].score! >= 2267, greedy);
const first = JSON.stringify(JSON.parse(readFileSync(join(EXAMPLES, "factory-scheduling/verifier/factory.json"), "utf8"))[0][0]);
const only = await factory(`const answer = JSON.stringify(jobs[0][0]) === ${JSON.stringify(first)} ? greedy : round;`);
check("one that only knows the scored factory fails on the hidden ones", only[1].pass && !only[2].pass && /hidden factory/.test(only[2].note), only);
for (const [name, body, why] of [
  ["a job left out", "const answer = round.slice(1);", /list of 800/],
  ["a job done twice", "const answer = round; answer[answer.length - 1] = answer[0];", /more often than it has steps/],
  ["a job that is not there", "const answer = round; answer[0] = 40;", /not a job number/],
  ["half a job", "const answer = round; answer[0] = 0.5;", /not a job number/],
] as const) {
  const [rung] = await factory(body);
  check(`${name}: refused on the first rung`, !rung.pass && why.test(rung.note), rung);
}

finish();
