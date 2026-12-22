import { readFileSync } from "node:fs";

function primesBelow(n) {
  let count = 0;
  for (let i = 2; i < n; i++) {
    let prime = true;
    for (let d = 2; d * d <= i; d++) if (i % d === 0) prime = false;
    if (prime) count++;
  }
  return count;
}

console.log(JSON.stringify(JSON.parse(readFileSync(0, "utf8")).map(primesBelow)));
