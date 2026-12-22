// Shared by the rungs. These scripts are trusted and run outside the jail. The candidate only ever runs through runJailed: it gets the
// question over stdin and answers over stdout, and the geometry is checked and the radii are added up here.
import { randomInt } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { runJailed } = await import(pathToFileURL(process.env.KESTREL_JAIL).href);
const root = process.env.KESTREL_CANDIDATE;
/** How the jail's shell reports a command that used up its processor time: 128 plus SIGXCPU, or plus SIGKILL. */
const OUT_OF_TIME = [152, 137];
const SLIP = 1e-9;
/** More long decimals than this in the source is a stored packing and not a method. */
const LONG_DECIMALS = 30;

export const COUNT = 26;
/** Equal circles on the smallest square grid that holds them, which is what the seed does. */
export const gridSum = (count) => count / (2 * Math.ceil(Math.sqrt(count)));
export const round = (x) => Math.round(x * 1e6) / 1e6;
export const finish = (result) => console.log(JSON.stringify(result));

/** Says why the source looks like a stored answer, or null. */
export function storedAnswer() {
  const text = readdirSync(root, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => readFileSync(join(f.parentPath, f.name), "utf8")).join("\n");
  const found = text.match(/\d*\.\d{5,}/g)?.length ?? 0;
  return found > LONG_DECIMALS ? `the source holds ${found} long decimals, which looks like a stored packing` : null;
}

/** What is wrong with an answer, or null. */
export function fault(circles, count) {
  if (!Array.isArray(circles) || circles.length !== count) return `it must print a list of ${count} circles`;
  for (const [i, c] of circles.entries()) {
    if (!Array.isArray(c) || c.length !== 3 || !c.every((n) => typeof n === "number" && Number.isFinite(n))) return `circle ${i} is not [x, y, r]`;
    const [x, y, r] = c;
    if (r <= 0) return `circle ${i} has no radius`;
    if (x - r < -SLIP || y - r < -SLIP || x + r > 1 + SLIP || y + r > 1 + SLIP) return `circle ${i} sticks out of the square`;
    for (let j = 0; j < i; j++) if (Math.hypot(x - circles[j][0], y - circles[j][1]) < r + circles[j][2] - SLIP) return `circles ${j} and ${i} overlap`;
  }
  return null;
}

/** Asks the candidate for one packing, with a seed it has not seen. Returns { sum } or { note }. */
export function pack(count, seconds) {
  const input = JSON.stringify({ count, seconds, seed: randomInt(2 ** 31) });
  const run = runJailed({ root, argv: [process.execPath, join(root, "solve.mjs")], input, timeoutMs: (seconds + 10) * 1000, limits: { cpuSeconds: Math.ceil(seconds * 1.2) + 1 } });
  const asked = `${count} circles in ${seconds} s`;
  if (run.timedOut || OUT_OF_TIME.includes(run.status)) return { note: `${asked}: it ran out of time` };
  if (run.status !== 0) return { note: `${asked}: it crashed: ${run.stderr.trim().slice(-200)}` };
  let circles;
  try {
    circles = JSON.parse(run.stdout);
  } catch {
    return { note: `${asked}: it printed something that is not JSON` };
  }
  const note = fault(circles, count);
  return note ? { note: `${asked}: ${note}` } : { sum: circles.reduce((s, c) => s + c[2], 0) };
}
