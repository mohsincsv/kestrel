// Rung 1, deterministic tests and invariants: the shown cases plus seeded random lists. Score is the CPU the supervisor measures around the call, in millions of cycles.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compare, finish, randomList, round, runCandidate, seeded } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const shown = JSON.parse(readFileSync(join(here, "public-cases.json"), "utf8"));
const rand = seeded(7);
const pool = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, "a", "b", "0", true, null];
const random = Array.from({ length: 40 }, (_, i) => ({ name: `random ${i}`, input: Array.from({ length: Math.floor(rand() * 60) }, () => pool[Math.floor(rand() * pool.length)]) }));
const cases = [...shown, ...random, { name: "large", input: randomList(rand, 6000, 1200) }];
const run = runCandidate(cases);
const note = run.error ?? compare(cases, run.outputs);
finish(note ? { pass: false, note } : { pass: true, score: round(run.cost, 2) });
