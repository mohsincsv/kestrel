import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { listExamples } from "../../swarm/examples.js";
import type { SwarmService } from "../../swarm/index.js";
import type { SessionHost } from "../host.js";
import { reply, stringEnum } from "./util.js";

// The swarm tool: the lead's handle on the swarm engine. It lists programs, adds a bundled one, reads a frontier, starts a run and stops one,
// so the owner can steer a long program from chat. The engine lives in this process; the bridge hands it over once at start-up.

const ACTIONS = ["list_programs", "add_example", "frontier", "list_runs", "start_run", "stop_run"] as const;

const Params = Type.Object({
  action: stringEnum(ACTIONS),
  program_id: Type.Optional(Type.String({ description: "A program's id, from list_programs." })),
  example_id: Type.Optional(Type.String({ description: "add_example: a bundled example's id, from list_programs." })),
  run_id: Type.Optional(Type.String({ description: "A run's id, from list_runs or start_run." })),
  waves: Type.Optional(Type.Integer({ minimum: 1, description: "start_run: how many waves to run." })),
  wave_size: Type.Optional(Type.Integer({ minimum: 1, description: "start_run: trajectories per wave." })),
  run_cap_usd: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "start_run: spend cap for this run in USD, under the per-run cap in Models and budget." })),
});
type Params = Static<typeof Params>;

const DESCRIPTION = [
  "The swarm engine: programs the owner is improving, each with a verified frontier, and the runs that push it.",
  "`list_programs` shows every program with its frontier epoch, head score and any run going, and the bundled examples.",
  "`add_example` takes `example_id` and makes a program of that example. An example that was already added keeps its frontier.",
  "`frontier` takes `program_id` and returns the head, the elites on each island and the recent runs.",
  "`list_runs` shows runs, newest first, for `program_id` or for all programs, with how many candidates each tried and how many passed every rung.",
  "`start_run` takes `program_id` and optionally `waves`, `wave_size` and `run_cap_usd`. It returns at once with the run id; the run's milestones appear in #general.",
  "`stop_run` takes `run_id` and ends the run, keeping everything it promoted.",
  "A run spends the owner's money on model calls, so start one only when the owner asks for it.",
].join(" ");

let engine: SwarmService | null = null;

/** Called once by the bridge after it builds the engine. */
export function provideSwarm(service: SwarmService): void {
  engine = service;
}

const json = (value: unknown) => reply(JSON.stringify(value, null, 2));
const need = (value: string | undefined, what: string, action: string) => {
  if (!value?.trim()) throw new Error(`\`${what}\` is required for ${action}.`);
  return value.trim();
};

export function swarmTool(host: SessionHost): ExtensionFactory {
  return (pi) => {
    pi.registerTool(
      defineTool({
        name: "swarm",
        label: "Swarm",
        description: DESCRIPTION,
        parameters: Params,
        async execute(_id, p: Params) {
          if (!engine) return reply("The swarm engine is not running in this Kestrel.", true);
          const swarm = engine;
          switch (p.action) {
            case "list_programs":
              return json({
                programs: swarm.programs().map((x) => ({
                  id: x.id,
                  name: x.name,
                  direction: x.direction,
                  epoch: x.head ? `v${x.head.epoch}` : null,
                  head_score: x.head?.score ?? null,
                  runs: x.runCount,
                  active_run: x.activeRunId,
                  ...(x.problem ? { problem: x.problem } : {}),
                })),
                examples: listExamples().map((e) => ({ id: e.id, name: e.name, objective: e.objective })),
              });
            case "add_example": {
              const id = need(p.example_id, "example_id", "add_example");
              const example = listExamples().find((e) => e.id === id);
              if (!example) throw new Error(`There is no example called ${id}. The examples are ${listExamples().map((e) => e.id).join(", ")}.`);
              const program = swarm.createProgram(example.path, { reuse: true });
              return json({ id: program.id, name: program.name, direction: program.direction, epoch: program.frontier ? `v${program.frontier.epoch}` : null, note: "It has not been run by this. Use start_run when the owner asks for a run." });
            }
            case "frontier": {
              const program = swarm.program(need(p.program_id, "program_id", "frontier"));
              const f = program.frontier;
              return json({
                id: program.id,
                name: program.name,
                objective: program.objective,
                direction: program.direction,
                epoch: f ? `v${f.epoch}` : null,
                head: f ? { score: f.head.score, metrics: f.head.metrics, artifact: f.head.artifact.id } : null,
                seed_artifact: program.seed.id,
                islands: f?.islands.map((i) => ({ island: i.index, elites: i.elites.map((e) => ({ score: e.score, epoch: e.epoch })) })) ?? [],
                recent_runs: program.runs.slice(0, 5).map((r) => ({ id: r.id, status: r.status, stop_reason: r.stopReason ?? null, promotions: r.promotions, best_score: r.bestScore, spend_usd: r.spendUsd })),
              });
            }
            case "list_runs":
              return json(swarm.runs(p.program_id?.trim() || undefined).slice(0, 20).map((r) => ({ id: r.id, program: r.programId, status: r.status, stop_reason: r.stopReason ?? null, ...(r.stopDetail ? { stop_detail: r.stopDetail } : {}), wave: `${r.wavesRun} of ${r.wavesPlanned}`, epoch: `v${r.epoch}`, start_score: r.startScore, best_score: r.bestScore, promotions: r.promotions, tried: r.coverage?.tried ?? null, verified: r.coverage?.verified ?? null, spend_usd: r.spendUsd })));
            case "start_run": {
              const settings = {
                ...(p.waves ? { waves: p.waves } : {}),
                ...(p.wave_size ? { waveSize: p.wave_size } : {}),
                ...(p.run_cap_usd ? { runCapUsd: p.run_cap_usd } : {}),
              };
              await swarm.refreshModels();
              const run = swarm.startRun(need(p.program_id, "program_id", "start_run"), settings, { workspaceId: host.record.workspaceId });
              return json({ run: run.id, status: run.status, waves_planned: run.wavesPlanned, epoch: `v${run.epoch}`, note: "Milestones post to #general. Use list_runs or frontier to check on it, and stop_run to end it." });
            }
            case "stop_run": {
              const run = await swarm.stopRun(need(p.run_id, "run_id", "stop_run"));
              return json({ run: run.id, status: run.status, stop_reason: run.stopReason ?? null, promotions: run.promotions, epoch: `v${run.epoch}`, best_score: run.bestScore });
            }
          }
        },
      }),
    );
  };
}
