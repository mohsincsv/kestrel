// Rung 0, smoke: a valid schedule of the scored factory in 2 seconds.
import { FACTORY, finish, schedule } from "./lib.mjs";

const { minutes, note } = schedule(FACTORY, 2);
finish(note ? { pass: false, note } : { pass: true, score: minutes });
