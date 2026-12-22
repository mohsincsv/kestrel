// U32: the `kestrel` command with the workbench closed. A run starts the engine by itself, outlives the command that started it, and
// reports what it proved; the same folder carries on from its frontier; the engine leaves when idle and makes way for the workbench.
import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { instanceId, kestrelKind, listProcesses } from "../../server/guardian.js";
import type { RunReport } from "../../shared/swarm.js";
import type { Overview } from "../../server/cli/operations.js";
import { check, finish, PORTS } from "./harness.js";
import { writeNumbersProgram } from "./swarm-fixture.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const KESTREL = join(ROOT, "bin", "kestrel.mjs");
const tmp = mkdtempSync(join(tmpdir(), "kestrel-u32-"));
const home = join(tmp, "home");
const work = join(tmp, "work");
mkdirSync(home);
mkdirSync(work);

const model = { id: "fake-model", name: "Fake model", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 };
const modelsFile = (explore: { provider: string; model: string }) => {
  const fake = { provider: "fake", model: model.id };
  return JSON.stringify({ tiers: { economy: explore, balanced: fake, frontier: fake }, providers: { fake: { baseUrl: `http://127.0.0.1:${PORTS.fake}/v1`, api: "openai-completions", apiKey: "none", models: [model] } } });
};
writeFileSync(join(home, "models.json"), modelsFile({ provider: "fake", model: model.id }));

const ENV = {
  KESTREL_HOME: home,
  KESTREL_MODELS_FILE: join(home, "models.json"),
  KESTREL_PORT: String(PORTS.api),
  KESTREL_BRIDGE_PORT: String(PORTS.bridge),
  KESTREL_LOCAL_MODEL_PORT: "1",
  FAKE_LLM_PORT: String(PORTS.fake),
};
const mine = () => listProcesses().filter((row) => kestrelKind(row.command, instanceId(home)) || (row.command.includes("server/supervisor.ts") && spawnedHere(row.pid)));
const supervisors = new Set<number>();
const spawnedHere = (pid: number) => supervisors.has(pid);
const kept: ChildProcess[] = [];
process.on("exit", () => {
  for (const child of kept) child.kill("SIGKILL");
  for (const row of mine()) {
    try {
      process.kill(row.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<boolean> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(50)) if (await cond()) return true;
  return cond();
}

interface Ran {
  code: number | null;
  out: string;
  err: string;
}
function launch(args: string[], env: Record<string, string> = {}): { child: ChildProcess; done: Promise<Ran>; err: () => string } {
  const child = spawn(process.execPath, [KESTREL, ...args], { cwd: work, env: { ...process.env, ...ENV, ...env } });
  let out = "";
  let err = "";
  child.stdout!.on("data", (d: Buffer) => (out += d));
  child.stderr!.on("data", (d: Buffer) => (err += d));
  return { child, err: () => err, done: new Promise((r) => child.once("close", (code) => r({ code, out, err }))) };
}
const kestrel = (args: string[], env?: Record<string, string>) => launch(args, env).done;

interface Health {
  role: string;
  supervisor?: number;
}
async function health(port = PORTS.bridge): Promise<Health | null> {
  try {
    const body = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as Health;
    if (body.supervisor) supervisors.add(body.supervisor);
    return body;
  } catch {
    return null;
  }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

kept.push(spawn(process.execPath, ["--import", "tsx", join(ROOT, "scripts/e2e/fake-llm.ts")], { cwd: ROOT, env: { ...process.env, ...ENV }, stdio: "ignore" }));
await until(async () => (await fetch(`http://127.0.0.1:${PORTS.fake}/v1/models`).catch(() => null)) !== null);
if (await health()) throw new Error(`port ${PORTS.bridge} is already in use; stop whatever holds it first`);

writeNumbersProgram(join(work, "numbers"), { run: { waves: 2, waveSize: 2, concurrency: 2 } });
const seedFile = () => readFileSync(join(work, "numbers/seed/a.txt"), "utf8");

console.log("== a run with nothing open");
const first = await kestrel(["run", "numbers", "--json"]);
const one = JSON.parse(first.out || "{}") as RunReport;
const engine = await health();
check("a run starts the engine by itself, follows the run to the end and prints one JSON report", first.code === 0 && /starting the engine/.test(first.err) && engine?.role === "engine" && one.run.status === "stopped" && one.run.stopReason === "waves-done", first);
check("the report carries the evidence: each promotion with the two readings behind it, chained from the start score to the best", one.promotions.length >= 1 && one.promotions.every((p) => p.score > p.over && p.artifact !== null) && one.promotions[0].over === one.run.startScore && one.promotions.at(-1)!.score === one.run.bestScore && one.promotions.at(-1)!.artifact === one.artifact?.id, one.promotions);
check("and what there is to apply: the files that differ from the seed", JSON.stringify(one.changes) === JSON.stringify([{ path: "a.txt", change: "changed" }]), one.changes);
check("progress went to stderr in plain lines", /^Wave 1 ended: /m.test(first.err) && /^Promoted: worker /m.test(first.err) && /^Run stopped: every planned wave ran\./m.test(first.err), first.err);
check("the caller's folder was not touched", seedFile() === "0\n" && readdirSync(join(work, "numbers")).length === 4);

console.log("== the same folder again, and what a run leaves");
const second = await kestrel(["run", "numbers", "--waves", "1", "--cap", "0.5", "--detach", "--json"]);
const detached = JSON.parse(second.out || "{}") as { runId: string; programId: string; capUsd: number };
check("--detach returns the run's id at once, on the same program, with the cap that was asked for", second.code === 0 && /^run-[0-9a-f]{8}$/.test(detached.runId) && detached.programId === one.program.id && detached.capUsd === 0.5, second);
const waited = JSON.parse((await kestrel(["wait", detached.runId, "--json"])).out || "{}") as RunReport;
check("an unchanged folder carries on from its frontier", waited.run.startEpoch === one.run.epoch && waited.run.startScore === one.run.bestScore, waited.run);
const [saved, kept1, text, status, greedy] = await Promise.all([
  kestrel(["result", one.run.id, "--out", "best"]),
  kestrel(["result", one.run.id, "--json"]),
  kestrel(["result", one.run.id]),
  kestrel(["status", "--json"]),
  kestrel(["run", "numbers", "--waves", "1", "--cap", "500", "--detach", "--json"]),
]);
check("--out writes the run's best files", saved.code === 0 && Number(readFileSync(join(work, "best/a.txt"), "utf8")) === one.run.bestScore && readFileSync(join(work, "best/b.txt"), "utf8") === "0\n", saved);
check("a finished run reports the same thing after a later one moved the frontier", (JSON.parse(kept1.out) as RunReport).artifact?.id === one.artifact?.id && waited.run.epoch > one.run.epoch, kept1);
check("the plain report names the score, the proof, the files and the cost", /^run-\w+ on Numbers: every planned wave ran\n {2}score {3}0 to \d+\n {2}proof {3}v2 read \d+ beside the old head's 0 /.test(text.out) && /files {3}changed a\.txt \(against the seed\)/.test(text.out) && /spent {3}\$[\d.]+ in /.test(text.out), text.out);
const view = JSON.parse(status.out || "{}") as Overview;
check("status shows the jail, the model behind each job, the caps and the runs", status.code === 0 && view.engine === "alone" && view.jail !== "none" && view.models?.explore[0] === "fake/fake-model" && view.spend.perRunCapUsd === 2 && view.spend.dailyCapUsd === 10 && view.runs.length >= 2 && view.programs.length === 1, view);
check("--cap can lower the owner's limit and never raise it", (JSON.parse(greedy.out || "{}") as { capUsd: number }).capUsd === 2, greedy);
await kestrel(["wait", JSON.parse(greedy.out).runId]);
const again = await kestrel(["result", one.run.id, "--out", "best"]);
check("a folder with something in it is never written to", again.code === 1 && /is not empty/.test(again.err), again);
writeFileSync(join(work, "numbers/verifier/rung0.cjs"), `${readFileSync(join(work, "numbers/verifier/rung0.cjs"), "utf8")}\n`);
const changed = JSON.parse((await kestrel(["run", "numbers", "--waves", "1", "--detach", "--json"])).out || "{}") as { programId: string; runId: string };
check("a folder whose verifier changed is a new program, because old scores no longer compare", changed.programId !== one.program.id, changed);
await kestrel(["wait", changed.runId]);

console.log("== a run outlives its command");
writeNumbersProgram(join(work, "long"), { name: "Long", run: { waves: 60, waveSize: 1, concurrency: 1 } });
const killed = launch(["run", "long"]);
await until(() => /run-[0-9a-f]{8} started/.test(killed.err()));
const longId = /run-[0-9a-f]{8}/.exec(killed.err())![0];
killed.child.kill("SIGKILL");
await killed.done;
const early = await kestrel(["wait", longId, "--timeout", "1", "--json"]);
check("the run goes on after its command is killed, and wait gives up after its timeout with exit code 3", early.code === 3 && (JSON.parse(early.out) as RunReport).run.status === "running", early);
const clash = await kestrel(["run", "long"]);
check("a second run on the same program is refused with the reason", clash.code === 1 && /already has a run going/.test(clash.err), clash);

console.log("== the workbench and the engine take turns");
const supervise = (args: string[] = []) => {
  const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "server/supervisor.ts"), ...args], { cwd: ROOT, env: { ...process.env, ...ENV } });
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d));
  kept.push(child);
  return { child, out: () => out, done: new Promise<number | null>((r) => child.once("close", r)) };
};
const refused = supervise();
const refusal = await refused.done;
check("Kestrel does not start over a run that is going, and says which", refusal === 1 && refused.out().includes(longId) && /kestrel stop <run>/.test(refused.out()) && (await health())?.role === "engine", refused.out());
const stopped = await kestrel(["stop", longId]);
check("stop ends a run and keeps what it promoted", stopped.code === 0 && /you stopped it/.test(stopped.out) && /proof {3}v2 /.test(stopped.out), stopped);
const enginePid = (await health())!.supervisor!;
const workbench = supervise();
await until(async () => (await health())?.role === "bridge" && (await health(PORTS.api)) !== null);
check("an idle engine makes way for the workbench", (await health())?.role === "bridge" && !alive(enginePid) && /took over from the engine/.test(workbench.out()), workbench.out());
const inside = JSON.parse((await kestrel(["status", "--json"])).out || "{}") as Overview;
check("the command then uses the workbench's engine, with the same programs and runs", inside.engine === "workbench" && inside.programs.length === 3 && inside.runs.some((r) => r.id === one.run.id), inside);
workbench.child.kill("SIGTERM");
await workbench.done;

console.log("== starting twice, leaving when idle");
const both = await Promise.all([kestrel(["status", "--json"], { KESTREL_ENGINE_IDLE_MS: "1500" }), kestrel(["status", "--json"], { KESTREL_ENGINE_IDLE_MS: "1500" })]);
check("two commands at once share one engine", both.every((r) => r.code === 0) && listProcesses().filter((row) => kestrelKind(row.command, instanceId(home)) === "service" && row.command.includes(":engine")).length === 1, both);
const idle = (await health())?.supervisor;
check("an engine with nothing to do leaves, and gives the home back", (await until(async () => (await health()) === null && (!idle || !alive(idle)), 15_000)) && !existsSync(join(home, "swarm/engine.lock")), { idle });

console.log("== what goes wrong is said plainly");
writeFileSync(join(home, "models.json"), modelsFile({ provider: "anthropic", model: "claude-haiku-5-5" }));
cpSync(join(work, "numbers"), join(work, "offline"), { recursive: true });
const [offline, unknown, noRun, badCap] = [await kestrel(["run", "offline"]), await kestrel(["run", "nowhere"]), await kestrel(["result", "run-00000000"]), await kestrel(["run", "numbers", "--cap", "free"])];
check("a run is refused before it starts when no connected provider offers its model", offline.code === 1 && /economy tier explores on anthropic\/claude-haiku-5-5, and no connected provider offers it/.test(offline.err), offline);
check("an unknown program, an unknown run and a bad flag each say what is wrong", unknown.code === 1 && /neither a folder with a program\.json nor a program/.test(unknown.err) && noRun.code === 1 && /No run run-00000000/.test(noRun.err) && badCap.code === 2 && /--cap must be a number above zero/.test(badCap.err), { unknown, noRun, badCap });
const elsewhere = await kestrel(["status"], { KESTREL_HOME: join(tmp, "other-home"), KESTREL_MODELS_FILE: join(home, "models.json") });
check("an engine that works in another home is never used by mistake", elsewhere.code === 1 && /works in .*home, not in .*other-home/.test(elsewhere.err), elsewhere);

const last = (await health())?.supervisor;
if (last) process.kill(last, "SIGTERM");
check("nothing is left running", await until(() => mine().length === 0), mine());
await finish();
