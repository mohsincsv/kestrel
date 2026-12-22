// Rung 0, smoke: cheap, and nothing hidden, because an agent worker hears this result while it works.
import { judge, report } from "./lib.mjs";

report(judge([{ input: 10, expected: 4 }, { input: 1000, expected: 168 }]));
