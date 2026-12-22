import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ArtifactRef, JailKind, ProgramSpec, Rung, RungResult } from "../../shared/swarm.js";
import { isProtected } from "./change-set.js";
import { relativeGain } from "./frontier-archive.js";
import { detectJail } from "./jail-cli.js";
import { CorruptStateError, InvalidTreeError, ProgramStore } from "./program-store.js";
import { removeTree } from "./sandbox.js";
import { SpecError } from "./spec.js";
import { VerifierGate } from "./verifier-gate.js";

/** What a dry run of a program folder found. No model is called and nothing is written outside a temporary folder. */
export interface ProgramCheck {
  /** False when a run would fail, or could promote something that is no better. */
  ok: boolean;
  name: string | null;
  problems: string[];
  warnings: string[];
  /** The unchanged seed on each rung, up to the first it fails. */
  rungs: RungResult[];
  /** The unchanged seed's scores on rung 2, in the order they were taken. */
  readings: number[];
  /** The largest gain two medians of three of those readings could show, which is how a run compares a candidate with the head. */
  noise: number | null;
  minImprovement: number | null;
}

export interface CheckOptions {
  jail?: JailKind;
  signal?: AbortSignal;
  /** Told what is about to be measured. */
  onStep?: (step: string) => void;
}

const JAIL_CLI = fileURLToPath(new URL("./jail-cli.ts", import.meta.url));
const READINGS = 6;

const percent = (share: number): string => `${Number((share * 100).toFixed(share < 0.1 ? 1 : 0))}%`;

/** The gain between the second best and the second worst reading: the medians when the three best land on one side and the three worst on the other. */
function noiseOf(spec: ProgramSpec, readings: number[]): number {
  const ranked = [...readings].sort((a, b) => (spec.direction === "maximize" ? b - a : a - b));
  return relativeGain(spec.direction, ranked[1], ranked.at(-2)!);
}

/** A round margin at twice the noise. */
const marginFor = (noise: number): number => Math.ceil(noise * 200) / 100;

/** Tries a program folder the way a run would, without a worker: the seed up the ladder, the top rung again and again, and a candidate with nothing in it. */
export async function checkProgram(source: string, opts: CheckOptions = {}): Promise<ProgramCheck> {
  const out: ProgramCheck = { ok: false, name: null, problems: [], warnings: [], rungs: [], readings: [], noise: null, minImprovement: null };
  const step = opts.onStep ?? (() => {});
  const home = realpathSync(mkdtempSync(join(tmpdir(), "kestrel-check-")));
  try {
    const store = new ProgramStore(join(home, "programs"));
    let made;
    try {
      made = store.create(source, Date.now());
    } catch (err) {
      if (err instanceof SpecError) out.problems.push(...err.problems.map((p) => `program.json: ${p}`));
      else if (err instanceof InvalidTreeError || err instanceof CorruptStateError) out.problems.push(err.message);
      else throw err;
      return out;
    }
    const { meta, spec } = made;
    out.name = spec.name;
    out.minImprovement = spec.minImprovement;
    const jail = opts.jail ?? detectJail();
    if (jail === "none") out.problems.push("this machine has no OS jail, so a run is refused unless the owner turns on allowUnjailed");
    const paths = store.paths(meta.id);
    const gate = new VerifierGate({ programId: meta.id, store, paths, spec, eta: 3, concurrency: 1, jailCli: JAIL_CLI, denyPaths: [paths.dir, home], jail, emit: () => {}, signal: opts.signal });

    for (const rung of [0, 1, 2] as const) {
      step(`rung ${rung} on the seed`);
      const r = await gate.measure(rung, meta.seed);
      out.rungs.push(r);
      if (!r.pass) {
        out.problems.push(`the seed fails rung ${rung}: ${r.note ?? "the rung gave no reason"}`);
        return out;
      }
    }
    const top = out.rungs[2].score;
    if (top === undefined) {
      out.problems.push("rung 2 passes but prints no score, so no candidate could be compared");
      return out;
    }
    for (const rung of [0, 1] as const) if (out.rungs[rung].score === undefined) out.warnings.push(`rung ${rung} prints no score, so when a wave is cut there, whoever arrived first stays`);

    await repeatTopRung(gate, meta.seed, spec, top, out, step);
    await tryWithoutHoldout(gate, meta.seed, out, step, opts.signal ?? new AbortController().signal);
    await tryHollow(gate, store, meta, spec, top, out, step);
    out.ok = out.problems.length === 0;
    return out;
  } finally {
    removeTree(home);
  }
}

type Step = (step: string) => void;

async function repeatTopRung(gate: VerifierGate, seed: ArtifactRef, spec: ProgramSpec, first: number, out: ProgramCheck, step: Step): Promise<void> {
  out.readings.push(first);
  while (out.readings.length < READINGS) {
    step(`rung 2 on the unchanged seed, reading ${out.readings.length + 1} of ${READINGS}`);
    const r = await gate.measure(2, seed);
    if (!r.pass || r.score === undefined) {
      out.problems.push(`the unchanged seed passed rung 2 and then failed it: ${r.note ?? "no score"}`);
      return;
    }
    out.readings.push(r.score);
  }
  const noise = noiseOf(spec, out.readings);
  out.noise = noise;
  if (!Number.isFinite(noise)) out.problems.push("the unchanged seed's rung 2 score moves around zero between readings, where a relative margin means nothing. Measure more steadily, or score on a scale that stays away from zero");
  else if (noise > spec.minImprovement) out.problems.push(`the unchanged seed looks ${percent(noise)} better than itself between readings and minImprovement is ${percent(spec.minImprovement)}, so luck alone could promote a candidate. Measure more steadily, or set minImprovement to ${marginFor(noise)} or more`);
  else if (noise * 2 > spec.minImprovement && noise > 0) out.warnings.push(`the unchanged seed looks up to ${percent(noise)} better than itself between readings, more than half of minImprovement (${percent(spec.minImprovement)})`);
}

async function tryWithoutHoldout(gate: VerifierGate, seed: ArtifactRef, out: ProgramCheck, step: Step, signal: AbortSignal): Promise<void> {
  step("rung 0 with the holdout out of reach");
  const r = await gate.tryRung0(seed, signal);
  if (!r.pass) out.warnings.push("rung 0 needs the holdout, so an agent worker cannot score its own copy. Move the hidden cases to rung 1 or 2");
}

async function tryHollow(gate: VerifierGate, store: ProgramStore, meta: { id: string; seed: ArtifactRef }, spec: ProgramSpec, seedScore: number, out: ProgramCheck, step: Step): Promise<void> {
  const seed = store.files(meta.id, meta.seed.id);
  const hollow = new Map([...seed].map(([path, data]) => [path, isProtected(path, spec.protectedPaths) ? data : Buffer.alloc(0)]));
  const artifact = store.putFiles(meta.id, hollow);
  if (artifact.id === meta.seed.id) return;
  let score: number | undefined;
  for (const rung of [0, 1, 2] as Rung[]) {
    step(`rung ${rung} on a candidate with every file empty`);
    const r = await gate.measure(rung, artifact);
    if (!r.pass) return;
    score = r.score;
  }
  if (score === undefined) return;
  if (relativeGain(spec.direction, score, seedScore) > spec.minImprovement) out.problems.push(`a candidate with every file empty passes all three rungs and scores ${score} against the seed's ${seedScore}, so a run would promote it. Test in rung 1 that the work still gets done`);
  else out.warnings.push(`a candidate with every file empty passes all three rungs, scoring ${score}. If that is not a valid answer, rung 1 should fail it`);
}
