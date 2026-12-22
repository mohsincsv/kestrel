// Rung 1, correctness: the edges, and every way an answer could be wrong. What passes here is trusted to be right.
import { judge, report } from "./lib.mjs";

report(
  judge([
    { input: 0, expected: 0 },
    { input: 2, expected: 0 },
    { input: 3, expected: 1 },
    { input: 100, expected: 25 },
    { input: 7920, expected: 1000 },
    { input: 10000, expected: 1229 },
  ]),
);
