// Shared by the rungs. These scripts are trusted and run outside the jail. Candidate code runs only through runCandidate: the cases go
// in over stdin, the output comes back over stdout, and the verifier alone compares it with its own reference. Cost is the CPU the
// supervisor measured around the command, outside the jail, so the command cannot report it or lower it.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expand, randomList, seeded } from "./gen.mjs";
import { reference } from "./reference.mjs";

export { randomList, seeded };
const { runJailed } = await import(pathToFileURL(process.env.KESTREL_JAIL).href);
const here = dirname(new URL(import.meta.url).pathname);
// The runner is one source string: the generator, then the script. It is passed on the command line, so it does not have to be readable inside the jail.
const RUNNER = `${readFileSync(join(here, "gen.mjs"), "utf8").replace(/^export /gm, "")}\n${readFileSync(join(here, "runner.mjs"), "utf8")}`;

export const decode = (v) => (v === "__NaN__" ? NaN : v === "__-0__" ? -0 : v === "__undef__" ? undefined : v);
export const encode = (v) => (Number.isNaN(v) ? "__NaN__" : Object.is(v, -0) ? "__-0__" : v === undefined ? "__undef__" : v);

/** Millions of CPU cycles the command used, or its wall time in milliseconds on a machine whose supervisor cannot read the CPU. */
const costOf = (run) => (run.cpu ? run.cpu.cycles / 1e6 : run.ms);
export const round = (x, places = 3) => Math.round(x * 10 ** places) / 10 ** places;

/** Runs the candidate's dedupe on each case in the jail, in one process that may not start others. */
export function runCandidate(cases, { timeoutMs = 15000 } = {}) {
  const root = process.env.KESTREL_CANDIDATE;
  const request = JSON.stringify({ module: join(root, "src", "dedupe.mjs"), cases });
  const run = runJailed({ root, argv: [process.execPath, "--input-type=module", "-e", RUNNER], input: request, timeoutMs });
  const cost = costOf(run);
  if (run.status !== 0) return { cost, error: run.timedOut ? `the candidate timed out after ${timeoutMs} ms` : `the candidate crashed: ${run.stderr.trim().slice(-200)}` };
  try {
    const outputs = JSON.parse(run.stdout.trim().split("\n").at(-1));
    if (!Array.isArray(outputs) || outputs.length !== cases.length) return { cost, error: "the candidate printed the wrong number of results" };
    return { cost, outputs };
  } catch {
    return { cost, error: "the candidate printed no readable result" };
  }
}

export const finish = (result) => console.log(JSON.stringify(result));

/** Compares each output with the reference, which this process computes itself. Returns a note for the first mismatch, or null. */
export function compare(cases, outputs) {
  for (let i = 0; i < cases.length; i++) {
    const name = cases[i].name ?? `case ${i}`;
    if (outputs[i].error) return `${name} threw ${outputs[i].error}`;
    const want = reference(expand(cases[i]).map(decode)).map(encode);
    if (JSON.stringify(outputs[i].result) !== JSON.stringify(want)) return `${name} returned ${JSON.stringify(outputs[i].result)?.slice(0, 120)}, expected ${JSON.stringify(want).slice(0, 120)}`;
  }
  return null;
}

export { expand };
