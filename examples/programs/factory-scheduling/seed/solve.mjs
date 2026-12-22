// Schedules a factory. Reads { jobs, seconds, seed } on stdin and prints the order in which the jobs take their next step.
import { readFileSync } from "node:fs";

const { jobs } = JSON.parse(readFileSync(0, "utf8"));
const order = [];
const steps = Math.max(...jobs.map((job) => job.length));
for (let step = 0; step < steps; step++) for (let j = 0; j < jobs.length; j++) if (step < jobs[j].length) order.push(j);
console.log(JSON.stringify(order));
