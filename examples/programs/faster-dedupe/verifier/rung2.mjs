// Rung 2, full benchmark: the hidden cases plus large random lists, all checked against this process's own reference. The lists are
// sent as seeds, new for every spawn, so nothing can be remembered between spawns. Cost is millions of CPU cycles per list, read by
// the supervisor outside the jail. A first run sizes the batch so the work is well above the cost of starting a process, then the
// median of three runs counts.
import { readFileSync } from "node:fs";
import { randomInt } from "node:crypto";
import { join } from "node:path";
import { compare, encode, expand, finish, round, runCandidate } from "./lib.mjs";
import { referenceNumbers } from "./reference.mjs";

const hidden = JSON.parse(readFileSync(join(process.env.KESTREL_HOLDOUT, "cases.json"), "utf8"));
const TARGET_MCYCLES = 1000;
const LIST = 20000;
const RANGE = 5000;
const CALIBRATION = 8;
const READINGS = 3;
const lists = (n) => Array.from({ length: n }, () => ({ name: "benchmark", gen: { seed: randomInt(2 ** 31), n: LIST, range: RANGE } }));
const wrong = (cases, run) => run.error ?? compare(hidden, run.outputs.slice(0, hidden.length)) ?? (run.outputs.slice(hidden.length).some((o, k) => o.error || JSON.stringify(o.result) !== JSON.stringify(referenceNumbers(expand(cases[hidden.length + k])).map(encode))) ? "a benchmark list came back wrong" : null);

function reading(batch) {
  const cases = [...hidden, ...lists(batch)];
  const run = runCandidate(cases);
  return { note: wrong(cases, run), perList: run.cost / batch };
}

const first = reading(CALIBRATION);
let note = first.note;
const batch = Math.min(100, Math.max(CALIBRATION, Math.ceil(TARGET_MCYCLES / Math.max(first.perList, 0.01))));
const perList = [];
for (let i = 0; i < READINGS && !note; i++) {
  const r = reading(batch);
  note = r.note;
  perList.push(r.perList);
}
const median = perList.sort((a, b) => a - b)[Math.floor(perList.length / 2)];
finish(note ? { pass: false, note } : { pass: true, score: round(median), metrics: { mcyclesPerList: median } });
