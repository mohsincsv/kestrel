// U30: models that explore beside the tier's own. A wave is spread over them, each call is reserved and charged at its own model's
// price, and a model nobody can answer for is refused before a run spends anything.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CascadeConfig, type CascadeView, type ModelRef, type ProgramDetail, type RunDetail, STRATEGIES, type SwarmEvent } from "../../shared/swarm.js";
import type { ModelsView } from "../../shared/types.js";
import { BriefBook, briefText } from "../../server/swarm/briefs.js";
import { SystemClock } from "../../server/swarm/clock.js";
import { SwarmService } from "../../server/swarm/index.js";
import { DEFAULT_CASCADE, type ModelClient, ModelCascade, parseCascadeConfig, SpendCapError, SpendLedger } from "../../server/swarm/model-cascade.js";
import { removeTree } from "../../server/swarm/sandbox.js";
import { SpecError } from "../../server/swarm/spec.js";
import { PatchWorker } from "../../server/swarm/workers.js";
import { check, finish, http, openStream, SECOND_MODEL, startStack } from "./harness.js";
import { patchOf, slotOf, writeNumbersProgram } from "./swarm-fixture.js";

const tmp = mkdtempSync(join(tmpdir(), "kestrel-u30-"));
process.on("exit", () => removeTree(tmp));
const distinct = (xs: unknown[]) => new Set(xs.map((x) => JSON.stringify(x))).size === xs.length;
const B = { provider: "beta", model: "b/large", inputPerMTok: 2, outputPerMTok: 8 };
const C = { provider: "gamma", model: "c", inputPerMTok: 1, outputPerMTok: 4 };

console.log("== the spread");
{
  const spec = { direction: "minimize" as const, minImprovement: 0, strategies: [...STRATEGIES], angles: [] as string[] };
  const wave = (book: BriefBook, n: number, size: number) => Array.from({ length: size }, (_, i) => book.next(n, i % 3, 100));
  const count = (briefs: Array<{ model?: ModelRef }>) => [undefined, B, C].map((m) => briefs.filter((b) => b.model?.model === m?.model).length).join();
  check("with no extra models, no brief names one", wave(new BriefBook(spec), 1, 4).every((b) => !("model" in b)));
  const book = new BriefBook(spec, [B, C]);
  const six = wave(book, 1, 6);
  check("a wave is spread evenly over the tier's model and the extra ones", count(six) === "2,2,2", six);
  const later = [2, 3, 4].flatMap((n) => wave(book, n, 4));
  const pairs = [...six, ...later].map((b) => `${b.strategy} ${b.model?.model ?? "tier"}`);
  check("no strategy stays with one model: every pair turns up within a few waves", new Set(pairs).size === 12, pairs);
  check("a worker is not told which model it is", !briefText({ strategy: "refine", model: B }, "minimize").includes(B.model));
}

console.log("== the config");
{
  const problems = (explorers: unknown): string => {
    try {
      parseCascadeConfig({ ...DEFAULT_CASCADE, explorers });
      return "";
    } catch (err) {
      return err instanceof SpecError ? err.problems.join("; ") : String(err);
    }
  };
  const { explorers: _none, ...old } = DEFAULT_CASCADE;
  check("a config saved before this existed still loads, with none", parseCascadeConfig(old).explorers.length === 0);
  check("a good list is kept as it is", problems([B, C]) === "" && JSON.stringify(parseCascadeConfig({ ...DEFAULT_CASCADE, explorers: [B, C] }).explorers) === JSON.stringify([B, C]));
  check("five models, a repeated one, a nameless one, and one with no price are refused, each saying why", /up to 4/.test(problems([1, 2, 3, 4, 5].map((n) => ({ ...B, model: `m${n}` })))) && /same model twice/.test(problems([B, B])) && /explorers\[0\]\.model must be a name/.test(problems([{ ...B, model: " " }])) && /explorers\[0\]\.outputPerMTok/.test(problems([{ ...B, outputPerMTok: undefined }])));
}

console.log("== the money");
{
  const config: CascadeConfig = { ...DEFAULT_CASCADE, maxOutputTokens: 4096, perRunCapUsd: 0.05, explorers: [B] };
  const asked: Array<ModelRef | undefined> = [];
  const events: Array<Record<string, unknown>> = [];
  const client: ModelClient = { complete: async (_t, req) => (asked.push(req.model), { text: "", inputTokens: 1000, outputTokens: 500, costUsd: 0, model: req.model?.model ?? "tier-model" }) };
  const ledger = new SpendLedger(join(tmp, "ledger.jsonl"), SystemClock);
  const cascade = new ModelCascade({ client, ledger, config: () => config, emit: (_r, e) => events.push(e as never) });
  cascade.beginRun("run-m");
  await cascade.complete("run-m", "explore", { prompt: "x".repeat(4000), model: B });
  await cascade.complete("run-m", "explore", { prompt: "x".repeat(4000) });
  const [plain, extra] = ledger.recent();
  const bound = ((4000 + 2048) * B.inputPerMTok + config.maxOutputTokens * B.outputPerMTok) / 1e6;
  check("a call on an extra model is reserved and charged at that model's price", Math.abs(extra.reservedUsd - bound) < 1e-12 && Math.abs(extra.costUsd - (1000 * 2 + 500 * 8) / 1e6) < 1e-12, extra);
  check("the ledger and the log name the model and claim no tier for it", extra.tier === null && extra.model === B.model && events[0].tier === null && events[0].model === "beta/b/large" && plain.tier === "economy" && !("model" in events[1]), events);
  check("the client was asked for that model once, and for the tier's the other time", asked.length === 2 && asked[0]?.model === B.model && asked[1] === undefined, asked);
  const refusal = async (run: () => Promise<unknown>) => run().then(() => null, (e: unknown) => e);
  check("audit and synthesis never run on an extra model, and neither does one the run did not start with", /not one of this run's explore models/.test(String(await refusal(() => cascade.complete("run-m", "audit", { prompt: "x", model: B })))) && /not one of this run's/.test(String(await refusal(() => cascade.complete("run-m", "explore", { prompt: "x", model: C })))) && asked.length === 2);
  check("a dearer model reaches the cap sooner than the tier's own would", (await refusal(() => cascade.complete("run-m", "explore", { prompt: "x".repeat(8000), model: B }))) instanceof SpendCapError && (await refusal(() => cascade.complete("run-m", "explore", { prompt: "x".repeat(8000) }))) === null);
}

console.log("== a whole run, in process");
{
  const used = new Map<string, string>();
  let edit = () => {};
  const modelClient: ModelClient = {
    async complete(tier, req) {
      const { wave, index } = slotOf(req.prompt);
      used.set(`${wave}.${index}`, req.model?.model ?? tier);
      if (wave === 1) edit();
      return { text: patchOf(["a.txt", "b.txt", "c.txt"][index % 3], String(10 * wave + index)), inputTokens: 100, outputTokens: 50, costUsd: 0, model: req.model?.model ?? "tier-model" };
    },
  };
  let offered = new Set([B.model, C.model]);
  const svc = new SwarmService({ home: join(tmp, "svc"), modelClient, worker: (c) => new PatchWorker(c), jail: "auto", rng: () => 0.4, offers: (m) => offered.has(m.model) });
  const refused = (() => {
    try {
      svc.setCascade({ ...DEFAULT_CASCADE, explorers: [{ ...B, model: "nobody" }] });
      return "";
    } catch (err) {
      return String(err);
    }
  })();
  check("a model no connected provider offers is refused when the config is saved, and nothing changes", /no connected provider offers beta\/nobody/.test(refused) && svc.cascadeView().config.explorers.length === 0, refused);
  svc.setCascade({ ...DEFAULT_CASCADE, explorers: [B, C] });
  const program = svc.createProgram(writeNumbersProgram(join(tmp, "svc-src")));
  edit = () => void svc.setCascade({ ...DEFAULT_CASCADE, explorers: [] });
  const run = await svc.whenStopped(svc.startRun(program.id, { waves: 2, waveSize: 3, concurrency: 2 }).id);
  const all = svc.run(run.id).waves.flatMap((w) => w.trajectories);
  check("each wave used all three models, and each record names the one that did its work", [1, 2].every((w) => distinct(all.filter((t) => t.wave === w).map((t) => t.brief!.model?.model ?? "tier"))) && all.every((t) => used.get(`${t.wave}.${t.index}`) === (t.brief!.model?.model ?? "economy")), [...used]);
  check("taking the models off the config mid-run changes the next run and not this one", all.length === 6 && all.every((t) => t.status !== "failed") && svc.cascadeView().config.explorers.length === 0, all.map((t) => t.status));
  edit = () => {};
  svc.setCascade({ ...DEFAULT_CASCADE, explorers: [B] });
  offered = new Set();
  let blocked = "";
  try {
    svc.startRun(program.id, { waves: 1 });
  } catch (err) {
    blocked = String(err);
  }
  check("a run does not start while a model on the list has lost its provider, and it says which", /no connected provider offers beta\/b\/large/.test(blocked), blocked);
  await svc.shutdown();
}

console.log("== the whole stack");
const stack = await startStack({ secondModel: true });
const api = `${stack.api}/api/swarm`;
const view = (await http<CascadeView>("GET", `${api}/cascade`)).body;
const choices = (await http<ModelsView>("GET", `${stack.api}/api/models`)).body.choices;
const offers = choices.find((c) => c.name === "fake")!.models;
check("a model's price is offered with it, at the dearest rate it charges, and a free one's is left out", JSON.stringify(offers.find((m) => m.id === SECOND_MODEL.id)?.price) === JSON.stringify({ inputPerMTok: 0.5, outputPerMTok: 1.6 }) && offers.find((m) => m.id === "fake-model")?.price === undefined, offers);
const nobody = await http<{ error: string }>("PUT", `${api}/cascade`, { config: { ...view.config, explorers: [{ provider: "openai", model: "gpt-x", inputPerMTok: 1, outputPerMTok: 1 }] } });
check("a provider that is not connected is refused over HTTP", nobody.status === 400 && /no connected provider offers openai\/gpt-x/.test(nobody.body.error), nobody);
const put = await http("PUT", `${api}/cascade`, { config: { ...view.config, explorers: [{ provider: "fake", model: SECOND_MODEL.id, inputPerMTok: 0.5, outputPerMTok: 1.6 }] } });
check("a listed one is saved", put.status === 200, put);

const EXAMPLE = fileURLToPath(new URL("../../examples/programs/faster-dedupe", import.meta.url));
async function wave(name: string, patch: Record<string, unknown>): Promise<{ run: RunDetail; events: SwarmEvent[] }> {
  const dir = join(stack.home, `src-${name}`);
  cpSync(EXAMPLE, dir, { recursive: true });
  writeFileSync(join(dir, "program.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "program.json"), "utf8")), name, ...patch }));
  const { program } = (await http<{ program: ProgramDetail }>("POST", `${api}/programs`, { path: dir })).body;
  const started = await http<{ run: { id: string } }>("POST", `${api}/programs/${program.id}/runs`, { settings: { waves: 1, waveSize: 4, concurrency: 2 } });
  const tap = await openStream(`${api}/runs/${started.body.run.id}/events`);
  await tap.next(((e: SwarmEvent) => e.type === "run-stopped") as never, 120_000);
  await new Promise((r) => setTimeout(r, 100));
  const { run } = (await http<{ run: RunDetail }>("GET", `${api}/runs/${started.body.run.id}`)).body;
  const events = tap.events as unknown as SwarmEvent[];
  tap.close();
  return { run, events };
}
for (const [name, patch, marker] of [["patch", {}, "#kestrel-swarm explore"], ["agent", { worker: "agent" }, "#kestrel-swarm agent"]] as const) {
  const { run, events } = await wave(name, patch);
  const named = run.waves[0].trajectories.map((t) => t.brief!.model?.model ?? "fake-model");
  const requests = stack.fakeRequests().filter((r) => `${r.system}${r.userTexts.join()}`.includes(marker));
  const madeFor = (id: string) => new Set(requests.filter((r) => `${r.system}${r.userTexts.join()}`.includes(id)).map((r) => r.model));
  check(`${name} worker: half the wave ran on the second model, and every request a worker made went to the model on its record`, named.filter((m) => m === SECOND_MODEL.id).length === 2 && run.waves[0].trajectories.every((t, i) => madeFor(t.id).size === 1 && madeFor(t.id).has(named[i])), { named, sent: requests.map((r) => r.model) });
  const spend = events.flatMap((e) => (e.type === "spend" && e.purpose === "explore" ? [e] : []));
  check(`${name} worker: spend on it is logged under its name at its provider's price, and the run stayed inside its caps`, spend.some((e) => e.tier === null && e.model === `fake/${SECOND_MODEL.id}` && Math.abs(e.costUsd - (10 * 0.4 + 5 * 1.6) / 1e6) < 1e-12) && spend.some((e) => e.tier === "economy") && run.stopReason === "waves-done", spend.slice(0, 3));
}
const ledger = (await http<CascadeView>("GET", `${api}/cascade`)).body.ledger;
check("the ledger names the real model of every call, sessions included", ledger.length > 0 && ledger.every((l) => [SECOND_MODEL.id, "fake-model"].includes(l.model)) && ledger.some((l) => l.model === SECOND_MODEL.id && l.tier === null), ledger.map((l) => [l.tier, l.model]));
finish();
