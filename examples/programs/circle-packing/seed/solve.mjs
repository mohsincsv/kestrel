// Packs `count` circles into the unit square. Reads { count, seconds, seed } on stdin and prints a list of [x, y, r].
import { readFileSync } from "node:fs";

const { count } = JSON.parse(readFileSync(0, "utf8"));
const side = Math.ceil(Math.sqrt(count));
const r = 1 / (2 * side);
const circles = Array.from({ length: count }, (_, i) => [r + 2 * r * (i % side), r + 2 * r * Math.floor(i / side), r]);
console.log(JSON.stringify(circles));
