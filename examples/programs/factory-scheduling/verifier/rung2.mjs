// Rung 2, full benchmark: one schedule with 15 seconds to find it, on a seed made up for this spawn. The hidden factories are scheduled
// too, and a method must keep at least half of its gain over round robin on them, so a stored schedule fails. A run takes this reading
// several times before it promotes anything, so one lucky schedule is not enough.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FACTORY, factory, finish, play, roundRobin, schedule } from "./lib.mjs";

const { factories } = JSON.parse(readFileSync(join(process.env.KESTREL_HOLDOUT, "factories.json"), "utf8"));
const gain = (jobs, minutes) => 1 - minutes / play(jobs, roundRobin(jobs)).minutes;

function judge() {
  const { minutes, note } = schedule(FACTORY, 15);
  if (note) return { pass: false, note };
  for (const jobs of factories.map(factory)) {
    const hidden = schedule(jobs, 3);
    if (hidden.note) return { pass: false, note: `on a hidden factory ${hidden.note}` };
    if (gain(FACTORY, minutes) > 0 && gain(jobs, hidden.minutes) < gain(FACTORY, minutes) / 2) return { pass: false, note: "it does much worse on a hidden factory than on the scored one" };
  }
  return { pass: true, score: minutes };
}
finish(judge());
