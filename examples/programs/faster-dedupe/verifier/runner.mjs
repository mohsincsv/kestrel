// Runs inside the jail, one process per call. The verifier prepends gen.mjs. It reads a request on stdin, imports the candidate, calls
// dedupe on each case and prints the results. The verifier that started it decides everything from those results and from the
// CPU reading the supervisor takes outside the jail. The built-ins it needs are captured before the candidate's code runs, so that
// code cannot change how results are collected or printed.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const { freeze, is } = Object;
const { isArray } = Array;
const { isNaN } = Number;
const { parse, stringify } = JSON;
const write = process.stdout.write.bind(process.stdout);
const describe = String;

const request = parse(readFileSync(0, "utf8"));
const decode = (v) => (v === "__NaN__" ? NaN : v === "__-0__" ? -0 : v === "__undef__" ? undefined : v);
const encode = (v) => (isNaN(v) ? "__NaN__" : is(v, -0) ? "__-0__" : v === undefined ? "__undef__" : v);
const encodeAll = (list) => {
  const out = [];
  for (let i = 0; i < list.length; i++) out[i] = encode(list[i]);
  return out;
};

const inputs = [];
for (let i = 0; i < request.cases.length; i++) {
  const list = expand(request.cases[i]);
  const decoded = [];
  for (let k = 0; k < list.length; k++) decoded[k] = decode(list[k]);
  inputs[i] = freeze(decoded);
}
const { dedupe } = await import(pathToFileURL(request.module).href);
const out = [];
for (let i = 0; i < inputs.length; i++) {
  try {
    const result = dedupe(inputs[i]);
    out[i] = { result: isArray(result) ? encodeAll(result) : null };
  } catch (err) {
    out[i] = { error: describe(err).slice(0, 200) };
  }
}
write(`\n${stringify(out)}\n`);
