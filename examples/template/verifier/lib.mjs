// Shared by the three rungs. A rung is trusted: it runs outside the jail and can read the holdout. The candidate is not, so it is only
// ever run through runJailed: inputs go in over stdin, answers come back over stdout, and the comparing and the measuring happen here.
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { runJailed } = await import(pathToFileURL(process.env.KESTREL_JAIL).href);

/** Runs the candidate on `cases`, a list of { input, expected }. Returns what is wrong with its answers, or null, and what it cost. */
export function judge(cases, timeoutMs = 15000) {
  const root = process.env.KESTREL_CANDIDATE;
  const run = runJailed({ root, argv: [process.execPath, join(root, "solve.mjs")], input: JSON.stringify(cases.map((c) => c.input)), timeoutMs });
  // CPU cycles are read by the supervisor outside the jail, so the candidate cannot report them, and they do not move with machine load.
  const cost = Math.round(run.cpu ? run.cpu.cycles / 1e6 : run.ms);
  if (run.status !== 0) return { cost, wrong: run.timedOut ? "it ran out of time" : `it crashed: ${run.stderr.trim().slice(-200)}` };
  let answers;
  try {
    answers = JSON.parse(run.stdout);
  } catch {
    return { cost, wrong: "it printed something that is not JSON" };
  }
  if (!Array.isArray(answers) || answers.length !== cases.length) return { cost, wrong: "it printed the wrong number of answers" };
  const bad = cases.findIndex((c, i) => JSON.stringify(answers[i]) !== JSON.stringify(c.expected));
  return { cost, wrong: bad < 0 ? null : `case ${bad} came back wrong` };
}

/** Prints a rung's result: the last JSON line on stdout decides. */
export const report = ({ wrong, cost }) => console.log(JSON.stringify(wrong ? { pass: false, note: wrong } : { pass: true, score: cost }));
