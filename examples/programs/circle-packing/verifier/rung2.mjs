// Rung 2, full benchmark: one packing with 15 seconds to find it, on a seed made up for this spawn. The hidden counts are packed too,
// and a method must keep at least half of its gain over the plain grid on them, so an answer that only knows 26 circles fails. A run
// takes this reading several times before it promotes anything, so one lucky packing is not enough.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COUNT, finish, gridSum, pack, round } from "./lib.mjs";

const { counts } = JSON.parse(readFileSync(join(process.env.KESTREL_HOLDOUT, "counts.json"), "utf8"));
const gain = (count, sum) => sum / gridSum(count) - 1;

function judge() {
  const { sum, note } = pack(COUNT, 15);
  if (note) return { pass: false, note };
  for (const count of counts) {
    const hidden = pack(count, 3);
    if (hidden.note) return { pass: false, note: hidden.note.replace(/^\d+ circles/, "a hidden count") };
    if (gain(COUNT, sum) > 0 && gain(count, hidden.sum) < gain(COUNT, sum) / 2) return { pass: false, note: "it does much worse on a hidden count than on 26 circles" };
  }
  return { pass: true, score: round(sum) };
}
finish(judge());
