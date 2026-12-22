// Rung 1, short benchmark: one schedule with 6 seconds to find it.
import { FACTORY, finish, schedule } from "./lib.mjs";

const { minutes, note } = schedule(FACTORY, 6);
finish(note ? { pass: false, note } : { pass: true, score: minutes });
