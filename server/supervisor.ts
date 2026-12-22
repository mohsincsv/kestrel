// kestrel-supervisor: one command that runs Kestrel. It starts every service in SERVICES,
// restarts a crashed one inside a budget, writes rotating logs, runs the guardian and hosts the local model.
// `pnpm start` runs it in production mode; `pnpm dev` adds `--dev` (tsx watch for the servers, plus Vite). The `kestrel` command starts
// it with `--engine` when the workbench is closed: the swarm engine alone, which ends when it has been idle for a while.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { KESTREL_HOME } from "./engine/crew.js";
import { ENGINE_NOT_NEEDED } from "./engine-exit.js";
import { killGroup, processTag, startGuardian, stopGroup } from "./guardian.js";
import { followModelsFile, modelCommand, type ModelHost } from "./model-host.js";
import { RotatingLog } from "./rotating-log.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEV = process.argv.includes("--dev");
const ENGINE_ONLY = process.argv.includes("--engine");
const LOGS = join(KESTREL_HOME, "logs");
const envNumber = (name: string, fallback: number) => Number(process.env[name]) || fallback;

type ServiceName = "api" | "bridge" | "web" | "engine";

interface ServiceSpec {
  name: ServiceName;
  /** Arguments to `node`; every service is a Node process spawned directly, with no pnpm or shell in between. */
  args: string[];
  env: Record<string, string>;
  port: number;
  healthUrl: string;
  readyTimeoutMs: number;
}

const API_PORT = envNumber("KESTREL_PORT", 4177);
const BRIDGE_PORT = envNumber("KESTREL_BRIDGE_PORT", 4178);
const WEB_PORT = 5177;
const TSX_CLI = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const VITE_CLI = join(ROOT, "node_modules", "vite", "bin", "vite.js");

function serverArgs(entry: string): string[] {
  const file = join(ROOT, entry);
  return DEV ? [TSX_CLI, "watch", "--clear-screen=false", file] : ["--import", "tsx", file];
}

const ENGINE: ServiceSpec = {
  name: "engine",
  args: serverArgs("server/swarm/engine-main.ts"),
  env: { NODE_ENV: "production" },
  port: BRIDGE_PORT,
  healthUrl: `http://127.0.0.1:${BRIDGE_PORT}/api/health`,
  readyTimeoutMs: 30_000,
};

const WORKBENCH: ServiceSpec[] = [
  {
    name: "api",
    args: serverArgs("server/index.ts"),
    env: DEV ? {} : { NODE_ENV: "production" },
    port: API_PORT,
    healthUrl: `http://127.0.0.1:${API_PORT}/api/health`,
    readyTimeoutMs: 30_000,
  },
  {
    name: "bridge",
    args: serverArgs("server/bridge/main.ts"),
    env: DEV ? {} : { NODE_ENV: "production" },
    port: BRIDGE_PORT,
    healthUrl: `http://127.0.0.1:${BRIDGE_PORT}/api/health`,
    readyTimeoutMs: 30_000,
  },
  ...(DEV
    ? [
        {
          name: "web" as const,
          args: [VITE_CLI, "--host", "127.0.0.1", "--port", String(WEB_PORT), "--strictPort"],
          env: {},
          port: WEB_PORT,
          healthUrl: `http://127.0.0.1:${WEB_PORT}/`,
          readyTimeoutMs: 30_000,
        },
      ]
    : []),
];

interface RestartPolicy {
  budget: number;
  windowMs: number;
  baseMs: number;
  capMs: number;
}

const POLICY: RestartPolicy = { budget: 5, windowMs: 10 * 60_000, baseMs: envNumber("KESTREL_RESTART_BASE_MS", 1_000), capMs: 30_000 };

type RestartDecision = { action: "restart"; delayMs: number; restarts: number[] } | { action: "give-up"; restarts: number[] };

/** `restarts` are the times of earlier restarts; the ones older than the window no longer count against the budget. */
function decideRestart(restarts: number[], now: number, policy: RestartPolicy): RestartDecision {
  const recent = restarts.filter((t) => now - t < policy.windowMs);
  if (recent.length >= policy.budget) return { action: "give-up", restarts: recent };
  return { action: "restart", delayMs: Math.min(policy.baseMs * 2 ** recent.length, policy.capMs), restarts: [...recent, now] };
}

type Phase =
  | { name: "starting"; child: ChildProcess }
  | { name: "healthy"; child: ChildProcess }
  | { name: "restarting"; timer: NodeJS.Timeout }
  | { name: "given-up" }
  | { name: "stopped" };

interface Service {
  spec: ServiceSpec;
  phase: Phase;
  restarts: number[];
  log: RotatingLog;
}

const supervisorLog = new RotatingLog(join(LOGS, "supervisor.log"));
const STOP_GRACE_MS = 5_000;

function note(line: string): void {
  supervisorLog.write(`${new Date().toISOString()} ${line}\n`);
  console.log(`[supervisor] ${line}`);
}

function shout(line: string): void {
  note(`!!! ${line}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const describeExit = (code: number | null, signal: NodeJS.Signals | null) => (signal ? `signal ${signal}` : `code ${code}`);

function portOpen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    sock.once("connect", () => {
      sock.destroy();
      done(true);
    });
    sock.once("error", () => done(false));
  });
}

async function healthy(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1_000) });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

let shuttingDown = false;

function launch(svc: Service): void {
  const { spec } = svc;
  const since = Date.now();
  const child = spawn(process.execPath, spec.args, {
    cwd: ROOT,
    argv0: processTag("service", spec.name),
    env: { ...process.env, ...spec.env },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const relay = (d: Buffer) => {
    svc.log.write(d);
    if (DEV) process.stdout.write(d);
  };
  child.stdout?.on("data", relay);
  child.stderr?.on("data", relay);
  child.once("error", (err) => {
    svc.log.write(`spawn failed: ${err.message}\n`);
    onExit(svc, child, null, null);
  });
  child.once("exit", (code, signal) => onExit(svc, child, code, signal));
  svc.phase = { name: "starting", child };
  note(`${spec.name} starting (pid ${child.pid})`);
  void (async () => {
    for (const until = since + spec.readyTimeoutMs; Date.now() < until; await sleep(200)) {
      if (svc.phase.name !== "starting" || svc.phase.child !== child) return;
      if (await healthy(spec.healthUrl)) {
        if (svc.phase.name !== "starting" || svc.phase.child !== child) return;
        svc.phase = { name: "healthy", child };
        note(`${spec.name} healthy (pid ${child.pid}, ${((Date.now() - since) / 1000).toFixed(1)} s)`);
        return;
      }
    }
    if (svc.phase.name === "starting" && svc.phase.child === child && child.pid) {
      note(`${spec.name} did not answer ${spec.healthUrl} within ${spec.readyTimeoutMs / 1000} s; killing it`);
      killGroup(child.pid);
    }
  })();
}

function onExit(svc: Service, child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
  const { phase, spec } = svc;
  if ((phase.name !== "starting" && phase.name !== "healthy") || phase.child !== child || shuttingDown) return;
  if (child.pid) void stopGroup(child.pid, STOP_GRACE_MS);
  if (ENGINE_ONLY && code === ENGINE_NOT_NEEDED) return void shutdown("the engine is not needed");
  const decision = decideRestart(svc.restarts, Date.now(), POLICY);
  svc.restarts = decision.restarts;
  if (decision.action === "give-up") {
    svc.phase = { name: "given-up" };
    shout(
      `${spec.name} GAVE UP: it exited (${describeExit(code, signal)}) after ${POLICY.budget} restarts in the last ${POLICY.windowMs / 60_000} minutes. ` +
        `It stays down until Kestrel is restarted. Its log: ${svc.log.file}`,
    );
    if (ENGINE_ONLY) void shutdown("the engine cannot run", 1);
    return;
  }
  note(
    `${spec.name} exited (${describeExit(code, signal)}); restart ${decision.restarts.length} of ${POLICY.budget} in ${decision.delayMs / 1000} s`,
  );
  svc.phase = { name: "restarting", timer: setTimeout(() => launch(svc), decision.delayMs) };
}

async function stopService(svc: Service): Promise<void> {
  const { phase } = svc;
  svc.phase = { name: "stopped" };
  if (phase.name === "restarting") clearTimeout(phase.timer);
  if ((phase.name === "starting" || phase.name === "healthy") && phase.child.pid) await stopGroup(phase.child.pid, STOP_GRACE_MS);
}

const services: Service[] = (ENGINE_ONLY ? [ENGINE] : WORKBENCH).map((spec) => ({ spec, phase: { name: "stopped" }, restarts: [], log: new RotatingLog(join(LOGS, `${spec.name}.log`)) }));
let stopGuardian: () => void = () => {};
let modelHost: ModelHost = { listening: false, stop: async () => {} };

async function shutdown(why: string, code = 0): Promise<void> {
  if (shuttingDown) {
    note(`${why} again; killing everything now`);
    for (const { phase } of services) if ((phase.name === "starting" || phase.name === "healthy") && phase.child.pid) killGroup(phase.child.pid);
    process.exit(1);
  }
  shuttingDown = true;
  note(`stopping (${why})`);
  stopGuardian();
  await Promise.all([...services.map(stopService), modelHost.stop()]);
  note("stopped; every child is gone");
  process.exit(code);
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => void shutdown(sig));
process.on("uncaughtException", (err) => {
  shout(`supervisor crashed: ${err.stack ?? err}`);
  void shutdown("crash", 1);
});

note(`Kestrel ${DEV ? "dev" : ENGINE_ONLY ? "engine" : "production"} supervisor (pid ${process.pid}); logs in ${LOGS}`);
if (!DEV && !ENGINE_ONLY && !existsSync(join(ROOT, "dist", "web", "index.html"))) note("dist/web is missing, so kestrel-api serves no UI; run `pnpm build` first");

stopGuardian = await startGuardian({ intervalMs: envNumber("KESTREL_GUARDIAN_INTERVAL_MS", 60_000), log: note });

/** An engine the command line left running gives up the port, unless it has a run going. Returns why it stays. */
async function takeOverEngine(): Promise<string | null> {
  const url = `http://127.0.0.1:${BRIDGE_PORT}`;
  try {
    const health = (await (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).json()) as { role?: string; home?: string; supervisor?: number };
    if (health.role !== "engine" || health.home !== KESTREL_HOME) return null;
    const res = await fetch(`${url}/api/engine/leave`, { method: "POST", signal: AbortSignal.timeout(2_000) });
    if (res.status === 409) return ((await res.json()) as { error: string }).error;
    for (const until = Date.now() + 10_000; Date.now() < until && health.supervisor && processAlive(health.supervisor); ) await sleep(100);
    note("took over from the engine the command line had started");
  } catch {
    // whatever holds the port is not an engine of ours; the check below names the port
  }
  return null;
}

if (!ENGINE_ONLY && (await portOpen(BRIDGE_PORT))) {
  const busy = await takeOverEngine();
  if (busy) {
    shout(`a run started from the command line has the engine: ${busy}. Wait for it, or end it with \`kestrel stop <run>\`, then start again.`);
    stopGuardian();
    process.exit(1);
  }
}

const taken: string[] = [];
for (const { spec } of services) if (await portOpen(spec.port)) taken.push(`${spec.name} (${spec.port})`);
if (taken.length) {
  shout(`port already in use for ${taken.join(", ")}. Is Kestrel already running? Stop it, then start again.`);
  stopGuardian();
  process.exit(1);
}

modelHost = await followModelsFile({
  command: modelCommand(),
  privatePort: Number(process.env.KESTREL_MODEL_PRIVATE_PORT) || undefined,
  idleMs: envNumber("KESTREL_MODEL_IDLE_MS", 10 * 60_000),
  logFile: join(LOGS, "model.log"),
  log: note,
});

for (const svc of services) launch(svc);
