// Rung 0, smoke: a valid packing of the scored count in 2 seconds, from source that is not a stored answer.
import { COUNT, finish, pack, round, storedAnswer } from "./lib.mjs";

const stored = storedAnswer();
const { sum, note } = stored ? { note: stored } : pack(COUNT, 2);
finish(note ? { pass: false, note } : { pass: true, score: round(sum) });
