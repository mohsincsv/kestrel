// The on-demand local model. When models.json sends a tier to 127.0.0.1:<KESTREL_LOCAL_MODEL_PORT>, the
// supervisor listens there and forwards to a model server it starts on the first request and stops once idle.
import { type ChildProcess, spawn } from "node:child_process";
import { watch } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { modelsFilePath, readModelsFile } from "./bridge/models-file.js";
import { processTag, stopGroup } from "./guardian.js";
import { RotatingLog } from "./rotating-log.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const READY_TIMEOUT_MS = 120_000;
const STOP_GRACE_MS = 5_000;
const LOOPBACK = new Set(["127.0.0.1", "localhost"]);
const FOLLOW_DEBOUNCE_MS = 300;

export interface ModelHostOptions {
  /** Where the bridge reaches the local model, per models.json. */
  port: number;
  /** The model server's argv. It must listen on `$KESTREL_LOCAL_MODEL_PORT`. */
  command: string[];
  /** Where the model server listens; a free loopback port when unset. */
  privatePort?: number;
  idleMs: number;
  logFile: string;
  log: (line: string) => void;
}

type Phase =
  | { name: "off" }
  | { name: "starting"; child: ChildProcess; ready: Promise<number> }
  | { name: "ready"; child: ChildProcess; port: number }
  | { name: "stopping"; child: ChildProcess; done: Promise<void> };

export interface ModelHost {
  /** False when the port was already taken, so the host stayed out of the way. */
  readonly listening: boolean;
  stop(): Promise<void>;
}

/** The port the model host should take, or why it stays off. `unreadable` means the file could not be read just now. */
export function localModelPort(): { port: number } | { off: string; unreadable?: true } {
  const port = Number(process.env.KESTREL_LOCAL_MODEL_PORT) || 8080;
  let file;
  try {
    file = readModelsFile();
  } catch (err) {
    return { off: `models.json is unreadable (${err instanceof Error ? err.message : err})`, unreadable: true };
  }
  for (const { provider } of Object.values(file.tiers)) {
    const baseUrl = (file.providers[provider] as { baseUrl?: string } | undefined)?.baseUrl;
    if (!baseUrl) continue;
    const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
    if (url && LOOPBACK.has(url.hostname) && Number(url.port) === port) return { port };
  }
  return { off: `no tier in models.json uses 127.0.0.1:${port}` };
}

export function modelCommand(): string[] {
  const raw = process.env.KESTREL_MODEL_COMMAND;
  if (!raw) return ["bash", join(ROOT, "scripts", "model-server.sh")];
  const argv: unknown = JSON.parse(raw);
  if (!Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === "string")) {
    throw new Error("KESTREL_MODEL_COMMAND must be a JSON array of strings");
  }
  return argv;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const seconds = (since: number) => `${((Date.now() - since) / 1000).toFixed(1)} s`;
const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createNetServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });
}

/** llama-server answers `/health` with 503 while it loads the model; any other answer means it is serving. */
function healthStatus(port: number): Promise<number | null> {
  return new Promise((done) => {
    const req = request({ host: "127.0.0.1", port, path: "/health", timeout: 1_000 }, (res) => {
      res.resume();
      done(res.statusCode ?? null);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => done(null));
    req.end();
  });
}

async function waitReady(child: ChildProcess, port: number): Promise<void> {
  for (const until = Date.now() + READY_TIMEOUT_MS; Date.now() < until; await sleep(200)) {
    if (exited(child)) throw new Error(`it exited (${child.exitCode ?? child.signalCode}) before answering`);
    const status = await healthStatus(port);
    if (status !== null && status !== 503) return;
  }
  throw new Error(`it did not answer /health within ${READY_TIMEOUT_MS / 1000} s`);
}

function fail(res: ServerResponse, message: string): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(502, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message, type: "kestrel_model_host" } }));
}

export async function startModelHost(opts: ModelHostOptions): Promise<ModelHost> {
  const output = new RotatingLog(opts.logFile);
  const tag = processTag("model", "llama-server");
  let phase: Phase = { name: "off" };
  let inFlight = 0;
  let idleTimer: NodeJS.Timeout | undefined;

  async function launch(): Promise<number> {
    const port = opts.privatePort ?? (await freePort());
    const since = Date.now();
    const child = spawn(opts.command[0], opts.command.slice(1), {
      cwd: ROOT,
      argv0: tag,
      env: { ...process.env, KESTREL_LOCAL_MODEL_PORT: String(port), KESTREL_PROCESS_TAG: tag },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (d: Buffer) => output.write(d));
    child.stderr?.on("data", (d: Buffer) => output.write(d));
    child.once("error", (err) => output.write(`spawn failed: ${err.message}\n`));
    child.once("exit", (code, signal) => {
      if ((phase.name === "starting" || phase.name === "ready") && phase.child === child) {
        phase = { name: "off" };
        opts.log(`model server exited on its own (${code ?? signal}); the next request starts it again`);
      }
    });
    opts.log(`model server starting on 127.0.0.1:${port} for a request (pid ${child.pid})`);
    const ready = waitReady(child, port).then(
      () => {
        if (phase.name === "starting" && phase.child === child) phase = { name: "ready", child, port };
        opts.log(`model server ready on 127.0.0.1:${port} (pid ${child.pid}, ${seconds(since)})`);
        return port;
      },
      async (err: Error) => {
        if (phase.name === "starting" && phase.child === child) phase = { name: "off" };
        if (child.pid) await stopGroup(child.pid, STOP_GRACE_MS);
        opts.log(`model server failed to start: ${err.message}; see ${opts.logFile}`);
        throw err;
      },
    );
    phase = { name: "starting", child, ready };
    return ready;
  }

  async function ensureReady(): Promise<number> {
    for (;;) {
      const current: Phase = phase;
      if (current.name === "ready") return current.port;
      if (current.name === "starting") return current.ready;
      if (current.name === "off") return launch();
      await current.done;
    }
  }

  async function stopModel(reason: string): Promise<void> {
    if (phase.name === "stopping") return phase.done;
    if (phase.name === "off") return;
    const { child } = phase;
    const done = (child.pid ? stopGroup(child.pid, STOP_GRACE_MS) : Promise.resolve()).then(() => {
      if (phase.name === "stopping" && phase.child === child) phase = { name: "off" };
      opts.log(`model server stopped (${reason}); its memory is free`);
    });
    phase = { name: "stopping", child, done };
    return done;
  }

  function settle(): void {
    if (--inFlight > 0) return;
    idleTimer = setTimeout(() => {
      if (inFlight === 0 && phase.name === "ready") void stopModel(`idle for ${opts.idleMs / 1000} s`);
    }, opts.idleMs);
  }

  async function forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    inFlight++;
    clearTimeout(idleTimer);
    res.once("close", settle);
    let port: number;
    try {
      port = await ensureReady();
    } catch (err) {
      return fail(res, `Kestrel could not start the local model: ${err instanceof Error ? err.message : err}`);
    }
    const upstream = request({ host: "127.0.0.1", port, method: req.method, path: req.url, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", (err) => fail(res, `local model: ${err.message}`));
    res.once("close", () => upstream.destroy());
    req.pipe(upstream);
  }

  const server = createServer((req, res) => void forward(req, res));
  const listening = await new Promise<boolean>((done) => {
    server.once("error", (err: NodeJS.ErrnoException) => {
      opts.log(
        err.code === "EADDRINUSE"
          ? `model host is off: 127.0.0.1:${opts.port} is already taken (a model server started by hand?), so Kestrel leaves it alone`
          : `model host is off: cannot listen on 127.0.0.1:${opts.port} (${err.message})`,
      );
      done(false);
    });
    server.listen(opts.port, "127.0.0.1", () => done(true));
  });
  if (!listening) return { listening: false, stop: async () => {} };
  opts.log(`model host listening on 127.0.0.1:${opts.port}; the model server starts on the first request and stops after ${opts.idleMs / 1000} s idle`);

  return {
    listening: true,
    async stop() {
      clearTimeout(idleTimer);
      server.close();
      server.closeAllConnections();
      await stopModel("Kestrel is stopping");
    },
  };
}

/**
 * Keeps a model host listening exactly while models.json sends a tier to the local model port. The file is read now and
 * again each time it changes (debounced), so moving a tier onto or off the local model needs no restart. A file that does
 * not read, such as a hand edit saved halfway, leaves the host as it is. A port that was taken is tried again at the
 * next change. The folder is watched, because a save replaces the file with a rename.
 */
export async function followModelsFile(opts: Omit<ModelHostOptions, "port">): Promise<ModelHost> {
  const file = modelsFilePath();
  let host: ModelHost | null = null;
  let stopped = false;
  let queue: Promise<void> = Promise.resolve();

  const reconcile = (first: boolean) =>
    (queue = queue.then(async () => {
      if (stopped) return;
      const want = localModelPort();
      if ("off" in want) {
        if (want.unreadable && !first) return opts.log(`model host unchanged: ${want.off}`);
        if (host?.listening) {
          await host.stop();
          opts.log(`model host stopped: ${want.off}`);
        } else if (first) opts.log(`model host is off: ${want.off}`);
        host = null;
        return;
      }
      if (!host?.listening) host = await startModelHost({ ...opts, port: want.port });
    }));

  await reconcile(true);
  let timer: NodeJS.Timeout | undefined;
  const watcher = watch(dirname(file), (_event, name) => {
    if (name && name !== basename(file) && !name.startsWith(`${basename(file)}.`)) return;
    clearTimeout(timer);
    timer = setTimeout(() => void reconcile(false), FOLLOW_DEBOUNCE_MS);
  });
  return {
    get listening() {
      return host?.listening ?? false;
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      watcher.close();
      await queue;
      await host?.stop();
    },
  };
}
