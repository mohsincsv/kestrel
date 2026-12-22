// Shared by the suites that use Kestrel without the workbench: a home of its own, the scripted model, and the `kestrel` command run the
// way a user runs it. Every process started for that home is killed on exit, a detached engine included.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { instanceId, kestrelKind, listProcesses } from "../../server/guardian.js";
import { PORTS } from "./harness.js";

export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const KESTREL = join(ROOT, "bin", "kestrel.mjs");
export const tmp = mkdtempSync(join(tmpdir(), "kestrel-headless-"));
export const home = join(tmp, "home");
export const work = join(tmp, "work");
mkdirSync(home);
mkdirSync(work);

const model = { id: "fake-model", name: "Fake model", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 };
/** Served by the scripted model too, and listed far above any price table. */
export const DEAR = { provider: "dear", model: "dear-model" };
export const modelsFile = (explore: { provider: string; model: string }) => {
  const fake = { provider: "fake", model: model.id };
  const served = { baseUrl: `http://127.0.0.1:${PORTS.fake}/v1`, api: "openai-completions", apiKey: "none" };
  return JSON.stringify({ tiers: { economy: explore, balanced: fake, frontier: fake }, providers: { fake: { ...served, models: [model] }, dear: { ...served, models: [{ ...model, id: DEAR.model, cost: { ...model.cost, output: 1000 } }] } } });
};
writeFileSync(join(home, "models.json"), modelsFile({ provider: "fake", model: model.id }));

export const ENV = {
  KESTREL_HOME: home,
  KESTREL_MODELS_FILE: join(home, "models.json"),
  KESTREL_PORT: String(PORTS.api),
  KESTREL_BRIDGE_PORT: String(PORTS.bridge),
  KESTREL_LOCAL_MODEL_PORT: "1",
  FAKE_LLM_PORT: String(PORTS.fake),
};
export const mine = () => listProcesses().filter((row) => kestrelKind(row.command, instanceId(home)) || (row.command.includes("server/supervisor.ts") && spawnedHere(row.pid)));
const supervisors = new Set<number>();
const spawnedHere = (pid: number) => supervisors.has(pid);
export const kept: ChildProcess[] = [];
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

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<boolean> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(50)) if (await cond()) return true;
  return cond();
}

interface Ran {
  code: number | null;
  out: string;
  err: string;
}
export function launch(args: string[], env: Record<string, string> = {}): { child: ChildProcess; done: Promise<Ran>; err: () => string } {
  const child = spawn(process.execPath, [KESTREL, ...args], { cwd: work, env: { ...process.env, ...ENV, ...env } });
  let out = "";
  let err = "";
  child.stdout!.on("data", (d: Buffer) => (out += d));
  child.stderr!.on("data", (d: Buffer) => (err += d));
  return { child, err: () => err, done: new Promise((r) => child.once("close", (code) => r({ code, out, err }))) };
}
export const kestrel = (args: string[], env?: Record<string, string>) => launch(args, env).done;

interface Health {
  role: string;
  supervisor?: number;
}
export async function health(port = PORTS.bridge): Promise<Health | null> {
  try {
    const body = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as Health;
    if (body.supervisor) supervisors.add(body.supervisor);
    return body;
  } catch {
    return null;
  }
}
export const alive = (pid: number) => {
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
