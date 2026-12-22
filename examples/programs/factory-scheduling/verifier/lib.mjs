// Shared by the rungs. These scripts are trusted and run outside the jail. The candidate only ever runs through runJailed: it gets the
// factory over stdin and answers over stdout, and the schedule is played out and timed here.
import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { runJailed } = await import(pathToFileURL(process.env.KESTREL_JAIL).href);
const root = process.env.KESTREL_CANDIDATE;
/** How the jail's shell reports a command that used up its processor time: 128 plus SIGXCPU, or plus SIGKILL. */
const OUT_OF_TIME = [152, 137];

/** The scored factory: 40 jobs, 20 machines, one step of 1 to 99 minutes per job and machine. */
export const FACTORY = JSON.parse(readFileSync(new URL("factory.json", import.meta.url), "utf8"));
export const finish = (result) => console.log(JSON.stringify(result));

/** A factory like the scored one, the same every time for one seed. */
export function factory({ seed, jobs, machines }) {
  let a = seed >>> 0;
  const below = (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  return Array.from({ length: jobs }, () => {
    const order = Array.from({ length: machines }, (_, m) => m);
    for (let i = machines - 1; i > 0; i--) {
      const k = below(i + 1);
      [order[i], order[k]] = [order[k], order[i]];
    }
    return order.map((m) => [m, 1 + below(99)]);
  });
}

/** Every job's first step, then every job's second, and so on, which is what the seed does. */
export const roundRobin = (jobs) => jobs[0].flatMap((_, step) => jobs.map((_job, j) => j));

/** Plays a schedule out. Returns { minutes }, or { note } when it is not one. */
export function play(jobs, order) {
  const total = jobs.reduce((n, job) => n + job.length, 0);
  if (!Array.isArray(order) || order.length !== total) return { note: `it must print a list of ${total} job numbers` };
  const next = jobs.map(() => 0);
  const jobFree = jobs.map(() => 0);
  const machineFree = [];
  for (const j of order) {
    if (!Number.isInteger(j) || j < 0 || j >= jobs.length) return { note: `${JSON.stringify(j)?.slice(0, 40)} is not a job number` };
    if (next[j] >= jobs[j].length) return { note: `job ${j} appears more often than it has steps` };
    const [machine, minutes] = jobs[j][next[j]++];
    jobFree[j] = machineFree[machine] = Math.max(jobFree[j], machineFree[machine] ?? 0) + minutes;
  }
  return { minutes: Math.max(...jobFree) };
}

/** Asks the candidate for one schedule, with a seed it has not seen. Returns { minutes } or { note }. */
export function schedule(jobs, seconds) {
  const input = JSON.stringify({ jobs, seconds, seed: randomInt(2 ** 31) });
  const run = runJailed({ root, argv: [process.execPath, join(root, "solve.mjs")], input, timeoutMs: (seconds + 10) * 1000, limits: { cpuSeconds: Math.ceil(seconds * 1.2) + 1 } });
  if (run.timedOut || OUT_OF_TIME.includes(run.status)) return { note: `it ran out of time, with ${seconds} s to use` };
  if (run.status !== 0) return { note: `it crashed: ${run.stderr.trim().slice(-200)}` };
  try {
    return play(jobs, JSON.parse(run.stdout));
  } catch {
    return { note: "it printed something that is not JSON" };
  }
}
