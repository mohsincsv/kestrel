// Rung 1, short benchmark: one packing with 6 seconds to find it.
import { COUNT, finish, pack, round } from "./lib.mjs";

const { sum, note } = pack(COUNT, 6);
finish(note ? { pass: false, note } : { pass: true, score: round(sum) });
