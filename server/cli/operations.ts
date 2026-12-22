// What the `kestrel` command and its MCP server can do, once each. Both only word the results differently.
import { cpSync, existsSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CascadeView, ProgramDetail, ProgramSummary, RunReport, RunSettings, RunSummary, SwarmEvent } from "../../shared/swarm.js";
import { KESTREL_HOME } from "../engine/crew.js";
import { ProgramStore } from "../swarm/program-store.js";
import { type EngineClient, EngineError } from "./client.js";

export type RunChoices = Partial<Pick<RunSettings, "waves" | "waveSize" | "concurrency" | "runCapUsd">>;

export interface StartedRun {
  run: RunSummary;
  program: ProgramDetail;
  /** The run's hard spend limit: what was asked for, never more than the owner's own cap. */
  capUsd: number;
}

export interface Overview {
  /** `workbench` when Kestrel is open, `alone` when the engine was started for the command line. */
  engine: "workbench" | "alone";
  home: string;
  jail: CascadeView["jail"];
  /** The model each job runs on. */
  models: { explore: string[]; audit: string; synthesis: string } | null;
  /** The explore models no connected provider offers. A run is refused until this is empty. */
  missing: string[];
  spend: { todayUsd: number; dailyCapUsd: number; perRunCapUsd: number };
  programs: Array<Pick<ProgramSummary, "id" | "name" | "activeRunId"> & { score: number | null; epoch: number | null }>;
  runs: RunSummary[];
}

const STARTER = fileURLToPath(new URL("../../examples/template", import.meta.url));

/** A folder that is missing or has nothing in it, so nothing of the caller's is ever overwritten. */
function newFolder(folder: string, instead: string): string {
  const dest = resolve(folder);
  if (existsSync(dest) && readdirSync(dest).length) throw new EngineError(`${dest} is not empty. ${instead}`);
  return dest;
}

/** Copies the starter program, which passes `check` as it is. */
export function createStarter(folder: string): { folder: string; files: string[] } {
  const dest = newFolder(folder, "Give a new folder for the program.");
  cpSync(STARTER, dest, { recursive: true });
  const files = readdirSync(dest, { recursive: true, withFileTypes: true }).flatMap((e) => (e.isFile() ? [relative(dest, join(e.parentPath, e.name))] : []));
  return { folder: dest, files: files.sort() };
}

/** `target` is a program folder, or the id of a program Kestrel already has. A folder it has seen before, unchanged, carries on from its frontier. */
export async function startRun(engine: EngineClient, target: string, choices: RunChoices): Promise<StartedRun> {
  const folder = resolve(target);
  const program = existsSync(join(folder, "program.json"))
    ? (await engine.call<{ program: ProgramDetail }>("POST", "/programs", { path: folder, reuse: true })).program
    : (await engine.call<{ program: ProgramDetail }>("GET", `/programs/${encodeURIComponent(target)}`).catch((err: Error) => {
        throw new EngineError(`${target} is neither a folder with a program.json nor a program Kestrel knows (${err.message})`);
      })).program;
  const { run } = await engine.call<{ run: RunSummary }>("POST", `/programs/${program.id}/runs`, { settings: choices });
  const { config } = await engine.call<CascadeView>("GET", "/cascade");
  return { run, program, capUsd: Math.min(choices.runCapUsd ?? program.spec.run.runCapUsd ?? Infinity, config.perRunCapUsd) };
}

/** Follows a run until it stops, or for `timeoutMs`. The run goes on either way. Returns whether it has stopped. */
export async function followRun(engine: EngineClient, runId: string, opts: { timeoutMs?: number; signal?: AbortSignal; onEvent?: (e: SwarmEvent) => void } = {}): Promise<boolean> {
  const signals = [opts.signal, opts.timeoutMs === undefined ? undefined : AbortSignal.timeout(opts.timeoutMs)].filter((s): s is AbortSignal => s !== undefined);
  for await (const e of engine.events(runId, 0, signals.length ? AbortSignal.any(signals) : undefined)) {
    opts.onEvent?.(e);
    if (e.type === "run-stopped") return true;
  }
  return false;
}

export const readRun = async (engine: EngineClient, runId: string): Promise<RunReport> => (await engine.call<{ report: RunReport }>("GET", `/runs/${encodeURIComponent(runId)}/report`)).report;

export const stopRun = async (engine: EngineClient, runId: string): Promise<RunSummary> => (await engine.call<{ run: RunSummary }>("POST", `/runs/${encodeURIComponent(runId)}/stop`)).run;

/** Writes the run's best files to a new or empty folder. */
export function saveArtifact(report: RunReport, folder: string): string {
  if (!report.artifact) throw new EngineError("this run was recorded before Kestrel kept which files it ended with");
  const dest = newFolder(folder, "Give a new folder, then copy what you want from it.");
  new ProgramStore(join(KESTREL_HOME, "programs")).materialize(report.program.id, report.artifact.id, dest);
  return dest;
}

export async function overview(engine: EngineClient): Promise<Overview> {
  const [view, { programs }, { runs }] = await Promise.all([engine.call<CascadeView>("GET", "/cascade"), engine.call<{ programs: ProgramSummary[] }>("GET", "/programs"), engine.call<{ runs: RunSummary[] }>("GET", "/runs")]);
  const { config, tiers, missing, spend, jail } = view;
  const on = (tier: keyof NonNullable<typeof tiers>) => `${tiers![tier].provider}/${tiers![tier].model}`;
  return {
    engine: engine.host === "bridge" ? "workbench" : "alone",
    home: KESTREL_HOME,
    jail,
    models: tiers ? { explore: [on(config.rules.explore), ...config.explorers.map((m) => `${m.provider}/${m.model}`)], audit: on(config.rules.audit), synthesis: on(config.rules.synthesis) } : null,
    missing,
    spend: { todayUsd: spend.dayUsd, dailyCapUsd: config.dailyCapUsd, perRunCapUsd: config.perRunCapUsd },
    programs: programs.map((p) => ({ id: p.id, name: p.name, activeRunId: p.activeRunId, score: p.head?.score ?? null, epoch: p.head?.epoch ?? null })),
    runs: runs.slice(0, 10),
  };
}
