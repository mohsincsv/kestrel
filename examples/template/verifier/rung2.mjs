// Rung 2, the score that decides a promotion: hidden cases, large enough that the work outweighs starting the process. The median of
// three runs is steadier than one.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { judge, report } from "./lib.mjs";

const hidden = JSON.parse(readFileSync(join(process.env.KESTREL_HOLDOUT, "cases.json"), "utf8"));
const runs = [];
while (runs.length < 3 && !runs.at(-1)?.wrong) runs.push(judge(hidden));
report(runs.at(-1).wrong ? runs.at(-1) : runs.sort((a, b) => a.cost - b.cost)[1]);
