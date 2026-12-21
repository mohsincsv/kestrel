// U8: the supervisor the way the owner runs it (`pnpm start`). Both services healthy, a killed bridge restarted
// inside the budget and given up past it, a kernel that does not outlive its bridge, the on-demand local model
// (stand-in) streaming through and stopping when idle, the default model command through scripts/model-server.sh,
// the guardian after a supervisor crash and on its interval, rotating logs, a clean stop on SIGTERM and SIGINT,
// and a model port the owner already took.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { instanceId, kestrelKind, listProcesses, processTag } from "../../server/guardian.js";
import type { ChatSession, StreamEvent } from "../../shared/types.js";
import { check, finish, http, openStream, PORTS } from "./harness.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");
const KERNEL_SCRIPT = join(ROOT, "server", "kernel", "kernel.py");
const MODEL_PORT = Number(process.env.E2E_MODEL_PORT || 8897);
const MODEL_PRIVATE_PORT = Number(process.env.E2E_MODEL_PRIVATE_PORT || 8898);
const LOG_MAX_BYTES = 300;
const IDLE_MS = 1500;
const ALL_PORTS = [PORTS.api, PORTS.bridge, PORTS.fake, MODEL_PORT, MODEL_PRIVATE_PORT];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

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

async function until(cond: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(100)) if (await cond()) return true;
  return cond();
}

const home = mkdtempSync(join(tmpdir(), "kestrel-e2e-u8-"));
// This suite's supervisors run with KESTREL_HOME=home, so only processes tagged with this instance are ours to kill.
const MINE = instanceId(home);
const logs = join(home, "logs");
const workspaceDir = join(home, "workspace");
mkdirSync(workspaceDir);
writeFileSync(join(workspaceDir, "notes.txt"), "hello\n");
writeFileSync(join(home, "config.json"), JSON.stringify({ ownerName: "Tester", leadName: null, kestrelOnly: true }));
const model = (id: string) => ({ id, name: id, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 });
writeFileSync(
  join(home, "models.json"),
  JSON.stringify({
    tiers: { economy: { provider: "local", model: "kestrel-local" }, balanced: { provider: "fake", model: "fake-model" }, frontier: { provider: "fake", model: "fake-model" } },
    providers: {
      local: { baseUrl: `http://127.0.0.1:${MODEL_PORT}/v1`, api: "openai-completions", apiKey: "none", models: [model("kestrel-local")] },
      fake: { baseUrl: `http://127.0.0.1:${PORTS.fake}/v1`, api: "openai-completions", apiKey: "none", models: [model("fake-model")] },
    },
  }),
);

const spawned: ChildProcess[] = [];
const planted: number[] = [];
let supervisorOut: string[] = [];

process.on("exit", (code) => {
  for (const child of spawned) if (child.pid && child.exitCode === null) signalGroup(child.pid, "SIGKILL");
  for (const pid of planted) if (alive(pid)) process.kill(pid, "SIGKILL");
  for (const row of listProcesses()) if (kestrelKind(row.command, MINE)) signalGroup(row.pid, "SIGKILL");
  if (code !== 0) console.log(`--- supervisor output (last lines)\n${supervisorOut.slice(-40).join("\n")}`);
  rmSync(home, { recursive: true, force: true });
});

function signalGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // already gone
    }
  }
}

for (const port of ALL_PORTS) if (await portOpen(port)) throw new Error(`port ${port} is already in use; stop whatever holds it first`);

const fakeLog = join(home, "fake-llm.jsonl");
const standInLog = join(home, "stand-in.jsonl");
const fake = spawn(TSX, [join(ROOT, "scripts/e2e/fake-llm.ts")], {
  cwd: ROOT,
  env: { ...process.env, FAKE_LLM_PORT: String(PORTS.fake), FAKE_LLM_LOG: fakeLog },
  detached: true,
  stdio: "ignore",
});
spawned.push(fake);

const SUPERVISOR_ENV = {
  KESTREL_HOME: home,
  KESTREL_MODELS_FILE: join(home, "models.json"),
  KESTREL_PORT: String(PORTS.api),
  KESTREL_BRIDGE_PORT: String(PORTS.bridge),
  KESTREL_LOCAL_MODEL_PORT: String(MODEL_PORT),
  KESTREL_MODEL_PRIVATE_PORT: String(MODEL_PRIVATE_PORT),
  KESTREL_MODEL_COMMAND: JSON.stringify([process.execPath, "--import", "tsx", join(ROOT, "scripts/e2e/fake-llm.ts")]),
  FAKE_LLM_PORT: String(MODEL_PRIVATE_PORT),
  FAKE_LLM_LOG: standInLog,
  KESTREL_MODEL_IDLE_MS: String(IDLE_MS),
  KESTREL_LOG_MAX_BYTES: String(LOG_MAX_BYTES),
  KESTREL_GUARDIAN_INTERVAL_MS: "500",
  KESTREL_RESTART_BASE_MS: "100",
};

const shimDir = join(home, "bin");
const shimArgs = join(home, "llama-server-args.txt");
const dummyModel = join(home, "model.gguf");
mkdirSync(shimDir);
writeFileSync(dummyModel, "");
writeFileSync(
  join(shimDir, "llama-server"),
  [
    "#!/usr/bin/env bash",
    `printf '%s\\n' "$*" >> ${shQuote(shimArgs)}`,
    'while [ $# -gt 0 ]; do case "$1" in --port) port="$2"; shift ;; esac; shift; done',
    `FAKE_LLM_PORT="$port" exec ${shQuote(process.execPath)} --import tsx ${shQuote(join(ROOT, "scripts/e2e/fake-llm.ts"))}`,
    "",
  ].join("\n"),
  { mode: 0o755 },
);
/** The default model command (`bash scripts/model-server.sh`), with a fake llama-server first on PATH. */
const DEFAULT_MODEL_COMMAND = { KESTREL_MODEL_COMMAND: "", PATH: `${shimDir}:${process.env.PATH}`, KESTREL_LOCAL_MODEL: dummyModel };

interface Supervisor {
  proc: ChildProcess;
  lines: string[];
  /** The first line at or after `from` that matches, as its index and match. */
  waitFor(re: RegExp, from?: number, timeoutMs?: number): Promise<{ at: number; m: RegExpExecArray }>;
  healthyPid(name: string, from?: number): Promise<number>;
}

function startSupervisor(extraEnv: Record<string, string> = {}): Supervisor {
  const proc = spawn(process.execPath, ["--import", "tsx", join(ROOT, "server/supervisor.ts")], {
    cwd: ROOT,
    env: { ...process.env, ...SUPERVISOR_ENV, ...extraEnv },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  spawned.push(proc);
  const lines: string[] = [];
  supervisorOut = lines;
  let partial = "";
  const take = (d: Buffer) => {
    const parts = (partial + d.toString()).split("\n");
    partial = parts.pop() ?? "";
    lines.push(...parts);
  };
  proc.stdout?.on("data", take);
  proc.stderr?.on("data", take);
  const sup: Supervisor = {
    proc,
    lines,
    async waitFor(re, from = 0, timeoutMs = 20_000) {
      for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(50)) {
        for (let i = from; i < lines.length; i++) {
          const m = re.exec(lines[i]);
          if (m) return { at: i, m };
        }
      }
      throw new Error(`supervisor never printed ${re}; last lines:\n${lines.slice(-15).join("\n")}`);
    },
    async healthyPid(name, from = 0) {
      const { m } = await sup.waitFor(new RegExp(`${name} healthy \\(pid (\\d+)`), from);
      return Number(m[1]);
    },
  };
  return sup;
}

type Ev<T extends StreamEvent["type"]> = Extract<StreamEvent, { type: T }>;
const is =
  <T extends StreamEvent["type"]>(type: T) =>
  (e: StreamEvent): e is Ev<T> =>
    e.type === type;
const api = (path: string) => `http://127.0.0.1:${PORTS.api}${path}`;

async function say(chatId: string, prompt: string, modelTier?: string): Promise<{ text: string; deltas: number; end: Ev<"run_end"> }> {
  const tap = await openStream(api(`/api/chats/${chatId}/stream`));
  try {
    const sent = await http("POST", api(`/api/chats/${chatId}/messages`), { prompt, ...(modelTier ? { modelTier } : {}) });
    if (sent.status !== 202) throw new Error(`prompt refused: ${JSON.stringify(sent)}`);
    await tap.next(is("run_start"));
    const from = tap.cursor();
    const end = await tap.next(is("run_end"));
    const deltas = tap.events.slice(from, tap.cursor()).filter(is("text_delta"));
    return { text: deltas.map((e) => e.delta).join(""), deltas: deltas.length, end };
  } finally {
    tap.close();
  }
}

function kernelOf(bridgePid: number): number | undefined {
  return listProcesses().find((r) => r.ppid === bridgePid && r.command.includes(KERNEL_SCRIPT))?.pid;
}

function ppidOf(pid: number): number | undefined {
  return listProcesses().find((r) => r.pid === pid)?.ppid;
}

/** Starts `cmd` under bash with argv[0] set to `argv0`, then lets bash exit, so launchd adopts it as an orphan. */
function plantOrphan(argv0: string, cmd: string, ...args: string[]): number {
  const line = [cmd, ...args].map(shQuote).join(" ");
  const pid = Number(execFileSync("bash", ["-c", `( exec -a ${shQuote(argv0)} ${line} </dev/null >/dev/null 2>&1 ) & echo $!`], { encoding: "utf8" }).trim());
  planted.push(pid);
  return pid;
}

const PY_SLEEP = ["-c", "import time; time.sleep(600)"];

const A = startSupervisor();
const apiPidA = await A.healthyPid("api");
let bridgePid = await A.healthyPid("bridge");
check("pnpm start brings kestrel-api up healthy", (await http("GET", api("/api/health"))).status === 200);
check("pnpm start brings kestrel-bridge up healthy", (await http("GET", `http://127.0.0.1:${PORTS.bridge}/api/health`)).status === 200);
check("each service writes its own log under KESTREL_HOME/logs", ["api.log", "bridge.log", "supervisor.log"].every((f) => existsSync(join(logs, f))));
check("the model server is not running before anything asks for it", !(await portOpen(MODEL_PRIVATE_PORT)) && !A.lines.some((l) => l.includes("model server starting")));

const ws = await http("POST", api("/api/workspaces"), { path: workspaceDir });
const chat = await http<{ chat: ChatSession }>("POST", api(`/api/workspaces/${ws.body.workspace?.id}/chats`), {});
const chatId = chat.body.chat.id;
await say(chatId, "#py x = 41");
const kernelBefore = kernelOf(bridgePid);
check("a python cell starts a kernel under the bridge", kernelBefore !== undefined, listProcesses().filter((r) => r.command.includes(KERNEL_SCRIPT)));

let mark = A.lines.length;
process.kill(bridgePid, "SIGKILL");
await A.waitFor(/bridge exited \(signal SIGKILL\); restart 1 of 5/, mark);
const bridgeAfter = await A.healthyPid("bridge", mark);
check("kill -9 of the bridge brings a new bridge up healthy", bridgeAfter !== bridgePid && (await http("GET", `http://127.0.0.1:${PORTS.bridge}/api/health`)).status === 200);
check("the killed bridge's kernel does not outlive it", kernelBefore !== undefined && (await until(() => !alive(kernelBefore), 4000)));
bridgePid = bridgeAfter;
const afterCrash = await say(chatId, "#echo back after the crash");
check("a chat works after the restart", afterCrash.text === "echo: back after the crash" && !afterCrash.end.error, afterCrash);

const longText = "abcd".repeat(40);
mark = A.lines.length;
const t0 = Date.now();
const raw = await fetch(`http://127.0.0.1:${MODEL_PORT}/v1/chat/completions`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "kestrel-local", stream: true, messages: [{ role: "user", content: `#echo ${longText}` }] }),
});
const arrivals: number[] = [];
let body = "";
for await (const chunk of raw.body as unknown as AsyncIterable<Uint8Array>) {
  arrivals.push(Date.now());
  body += Buffer.from(chunk).toString("utf8");
}
const streamed = body
  .split("\n")
  .filter((l) => l.startsWith("data: {"))
  .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? "")
  .join("");
const { m: started } = await A.waitFor(/model server starting on 127\.0\.0\.1:(\d+) for a request \(pid (\d+)\)/, mark);
const modelPid = Number(started[2]);
check("the first request starts the model server on its private port", Number(started[1]) === MODEL_PRIVATE_PORT && raw.status === 200, { status: raw.status, line: started[0] });
check("the reply streams through the model host chunk by chunk", streamed === `echo: ${longText}` && arrivals.length > 3 && arrivals[arrivals.length - 1] - arrivals[0] >= 150, {
  chunks: arrivals.length,
  spanMs: arrivals[arrivals.length - 1] - arrivals[0],
  firstAfterMs: arrivals[0] - t0,
});

const viaBridge = await say(chatId, "#echo via the economy tier", "economy");
const reachedStandIn = existsSync(standInLog) && readFileSync(standInLog, "utf8").includes("#echo via the economy tier");
const reachedFake = existsSync(fakeLog) && readFileSync(fakeLog, "utf8").includes("#echo via the economy tier");
check("a chat on the local tier is answered by the model host's server", viaBridge.text === "echo: via the economy tier" && viaBridge.deltas >= 2 && reachedStandIn && !reachedFake, { viaBridge, reachedStandIn, reachedFake });

mark = A.lines.length;
await A.waitFor(/model server stopped \(idle for 1\.5 s\)/, mark, IDLE_MS + 8000);
check("the idle model server is stopped and its port freed", !alive(modelPid) && !(await portOpen(MODEL_PRIVATE_PORT)) && (await portOpen(MODEL_PORT)));

const markedOrphan = plantOrphan("python3", "python3", ...PY_SLEEP, KERNEL_SCRIPT, "--kestrel-instance", MINE);
const otherInstanceKernel = plantOrphan("python3", "python3", ...PY_SLEEP, KERNEL_SCRIPT, "--kestrel-instance", "00000000");
const otherInstanceService = plantOrphan(processTag("service", "bridge", "00000000"), "sleep", "600");
const elsewhereKernel = plantOrphan("python3", "python3", ...PY_SLEEP, join(home, "elsewhere", "server", "kernel", "kernel.py"));
const otherCheckout = plantOrphan("kestrel:model:00000000:llama-server", "sleep", "600");
const handRunModel = plantOrphan("llama-server", "sleep", "600");
const parented = spawn("python3", [...PY_SLEEP, KERNEL_SCRIPT, "--kestrel-instance", MINE], { stdio: "ignore" });
spawned.push(parented);
await sleep(300);
check("the look-alikes are orphans adopted by launchd", [elsewhereKernel, otherCheckout, handRunModel, otherInstanceKernel, otherInstanceService].every((p) => ppidOf(p) === 1));
check("the guardian reaps an orphaned kernel of this repo on its interval", await until(() => !alive(markedOrphan), 5000));
await sleep(1200);
check("the guardian leaves a kernel.py from another folder alone", alive(elsewhereKernel));
check("the guardian leaves another checkout's tagged process alone", alive(otherCheckout));
check("the guardian leaves another instance's kernel and service alone, even from this checkout", alive(otherInstanceKernel) && alive(otherInstanceService));
check("the guardian leaves a model server started by hand alone", alive(handRunModel));
check("the guardian leaves a kernel whose parent is alive alone", parented.pid !== undefined && alive(parented.pid));
for (const pid of [elsewhereKernel, otherCheckout, handRunModel, otherInstanceKernel, otherInstanceService, parented.pid!]) process.kill(pid, "SIGKILL");

await say(chatId, "#py y = 2");
const kernelA = kernelOf(bridgePid);
mark = A.lines.length;
await http("POST", `http://127.0.0.1:${MODEL_PORT}/v1/chat/completions`, { model: "kestrel-local", messages: [{ role: "user", content: "#echo wake" }] });
const { m: started2 } = await A.waitFor(/model server starting on .* \(pid (\d+)\)/, mark);
const modelA = Number(started2[1]);
process.kill(A.proc.pid!, "SIGKILL");
await until(() => A.proc.exitCode !== null || A.proc.signalCode !== null, 3000);
const orphans = { api: apiPidA, bridge: bridgePid, model: modelA };
check(
  "after kill -9 of the supervisor its api, bridge and model server are orphans",
  Object.values(orphans).every((p) => alive(p) && ppidOf(p) === 1) && kernelA !== undefined && alive(kernelA),
  { orphans, ppids: Object.values(orphans).map(ppidOf), kernelA },
);

const B = startSupervisor(DEFAULT_MODEL_COMMAND);
const apiB = await B.healthyPid("api");
bridgePid = await B.healthyPid("bridge");
check("the next start reaps the orphaned api, bridge and model server, then serves on the same ports", Object.values(orphans).every((p) => !alive(p)), {
  orphans,
  alive: Object.values(orphans).map(alive),
});
check("the orphaned bridge's kernel went with it", kernelA !== undefined && !alive(kernelA));
check(
  "the guardian says what it reaped",
  ["service", "model"].every((kind) => B.lines.some((l) => l.includes(`guardian: stopping orphaned ${kind}`))),
  B.lines.filter((l) => l.includes("guardian")),
);

const bridgeLines = B.lines.length;
let restarts = 0;
let gaveUp = false;
for (let kill = 1; kill <= 7 && !gaveUp; kill++) {
  mark = B.lines.length;
  process.kill(bridgePid, "SIGKILL");
  const { m } = await B.waitFor(/bridge (exited \(signal SIGKILL\); restart (\d) of 5|GAVE UP)/, mark);
  if (m[1] === "GAVE UP") {
    gaveUp = true;
  } else {
    restarts = Number(m[2]);
    bridgePid = await B.healthyPid("bridge", mark);
  }
}
check("the bridge is restarted 5 times, then given up on the 6th crash", restarts === 5 && gaveUp, { restarts, gaveUp, lines: B.lines.slice(bridgeLines) });
const supervisorLog = readFileSync(join(logs, "supervisor.log"), "utf8");
check("giving up is loud on stdout and in the supervisor log", B.lines.some((l) => l.startsWith("[supervisor] !!! bridge GAVE UP")) && supervisorLog.includes("!!! bridge GAVE UP"));
await sleep(2500);
check("a given-up bridge stays down", !(await portOpen(PORTS.bridge)) && !listProcesses().some((r) => r.command.includes("server/bridge/main.ts") && kestrelKind(r.command, MINE) === "service"));
const refused = await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#echo anyone there" });
check("kestrel-api keeps serving and tells the UI the bridge is unreachable", (await http("GET", api("/api/health"))).status === 200 && refused.status === 502, refused);

check(
  "logs rotate by size and keep 3 old files",
  existsSync(join(logs, "supervisor.log.1")) && existsSync(join(logs, "supervisor.log.3")) && !existsSync(join(logs, "supervisor.log.4")) && existsSync(join(logs, "bridge.log.1")),
);
const rotated = [1, 2, 3].map((n) => readFileSync(join(logs, `supervisor.log.${n}`), "utf8"));
check(
  "a rotated log holds at most the size cap, or a single line longer than it",
  rotated.every((text) => Buffer.byteLength(text) <= LOG_MAX_BYTES || text.trimEnd().split("\n").length === 1),
  rotated.map((text) => Buffer.byteLength(text)),
);

mark = B.lines.length;
const woke = await http("POST", `http://127.0.0.1:${MODEL_PORT}/v1/chat/completions`, { model: "kestrel-local", messages: [{ role: "user", content: "#echo wake" }] });
const modelB = Number((await B.waitFor(/model server starting on .* \(pid (\d+)\)/, mark)).m[1]);
const llamaArgv = existsSync(shimArgs) ? readFileSync(shimArgs, "utf8").trim() : "";
check(
  "the default command runs scripts/model-server.sh, which hands llama-server the private port, the model and its flags",
  woke.body.choices?.[0]?.message?.content === "echo: wake" &&
    llamaArgv === `--model ${dummyModel} --host 127.0.0.1 --port ${MODEL_PRIVATE_PORT} --ctx-size 16384 --parallel 1 --cache-type-k q8_0 --cache-type-v q8_0 --jinja --alias kestrel-local --log-disable`,
  { reply: woke.body, llamaArgv },
);
check("before SIGTERM the api and a model server are running", alive(apiB) && alive(modelB));
process.kill(B.proc.pid!, "SIGTERM");
const stoppedB = await until(() => B.proc.exitCode !== null, 10_000);
check("SIGTERM stops the supervisor", stoppedB && B.proc.exitCode === 0, { exitCode: B.proc.exitCode });
check("SIGTERM leaves no child alive", !alive(apiB) && !alive(modelB) && !listProcesses().some((r) => kestrelKind(r.command, MINE)), { apiB: alive(apiB), modelB: alive(modelB) });
const busy: number[] = [];
for (const port of [PORTS.api, PORTS.bridge, MODEL_PORT, MODEL_PRIVATE_PORT]) if (await portOpen(port)) busy.push(port);
check("SIGTERM frees every port", busy.length === 0, busy);

const squatter: Server = createServer((sock) => sock.end("squatter\n"));
await new Promise<void>((r) => squatter.listen(MODEL_PORT, "127.0.0.1", () => r()));
const C = startSupervisor();
await C.healthyPid("api");
await C.healthyPid("bridge");
check("with the model port already taken, the model host stays out of the way and says so", C.lines.some((l) => l.includes(`model host is off: 127.0.0.1:${MODEL_PORT} is already taken`)));
const reply = await new Promise<string>((done) => {
  const sock = createConnection({ host: "127.0.0.1", port: MODEL_PORT });
  let got = "";
  sock.on("data", (d) => (got += d.toString()));
  sock.on("close", () => done(got));
  sock.on("error", () => done(got));
});
check("the owner's model server keeps its port", reply === "squatter\n", reply);
process.kill(C.proc.pid!, "SIGINT");
check("SIGINT stops the supervisor and its services", (await until(() => C.proc.exitCode !== null, 10_000)) && !(await portOpen(PORTS.api)) && !(await portOpen(PORTS.bridge)));
await new Promise<void>((r) => squatter.close(() => r()));

signalGroup(fake.pid!, "SIGTERM");
await until(async () => !(await portOpen(PORTS.fake)), 5000);
await finish();
