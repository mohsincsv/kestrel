// Rung 0, smoke: the module loads and handles a small list. Score is the CPU the supervisor measures around the call, in millions of cycles.
import { compare, finish, randomList, round, runCandidate, seeded } from "./lib.mjs";

const rand = seeded(3);
const cases = [
  { name: "tiny", input: [1, 1, 2] },
  { name: "wide", input: Array.from({ length: 200 }, (_, i) => i % 40) },
  { name: "medium", input: randomList(rand, 3000, 600) },
];
const run = runCandidate(cases);
const note = run.error ?? compare(cases, run.outputs);
finish(note ? { pass: false, note } : { pass: true, score: round(run.cost, 2) });
