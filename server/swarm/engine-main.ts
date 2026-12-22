// kestrel-engine: the swarm engine on its own, for runs started from the command line while the workbench is closed. It answers on the
// bridge's port with the bridge's /api/swarm routes, and has no crew, triggers or channels, so nothing but a run you started can spend
// money. It leaves once it has been idle for a while, or when Kestrel starts and asks for the port.
import { join } from "node:path";
import express from "express";
import { INTERRUPTED } from "../bridge/crew-runs.js";
import { KernelManager } from "../bridge/kernel-manager.js";
import { loadModels } from "../bridge/models.js";
import { PiManagerPool } from "../bridge/pool.js";
import { KESTREL_HOME } from "../engine/crew.js";
import { ENGINE_NOT_NEEDED } from "../engine-exit.js";
import { loopbackGuard } from "../loopback-guard.js";
import { createSwarmService } from "./bridge-client.js";
import { swarmRouter } from "./http.js";
import { EngineLockedError } from "./instance-lock.js";
import type { SwarmService } from "./index.js";

const PORT = Number(process.env.KESTREL_BRIDGE_PORT || 4178);
const IDLE_MS = Number(process.env.KESTREL_ENGINE_IDLE_MS) || 10 * 60_000;

const models = await loadModels();
const kernels = new KernelManager({
  bridgeUrl: `http://127.0.0.1:${PORT}`,
  pidDir: join(KESTREL_HOME, "kernels"),
  session: (id) => {
    throw new Error(`session ${id} asked for a Python kernel, which the engine on its own does not run`);
  },
});
const pool = new PiManagerPool(models, kernels);

let swarm: SwarmService;
try {
  swarm = createSwarmService(models, KESTREL_HOME, pool);
} catch (err) {
  if (!(err instanceof EngineLockedError)) throw err;
  console.error(`[engine] ${err.message}`);
  process.exit(ENGINE_NOT_NEEDED);
}

let open = 0;
let lastUsed = Date.now();
let leaving = false;

const app = express();
app.use(loopbackGuard);

// Asked before anything is counted, so that watching an idle engine does not keep it here.
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, role: "engine", port: PORT, home: KESTREL_HOME, supervisor: process.ppid });
});

app.use((_req, res, next) => {
  open++;
  res.once("close", () => {
    open--;
    lastUsed = Date.now();
  });
  next();
});
app.use(express.json({ limit: "1mb" }));

/** Kestrel asks for this before it starts. A run in progress keeps the engine where it is. */
app.post("/api/engine/leave", (_req, res) => {
  const runs = swarm.activeRuns();
  if (runs.length) return void res.status(409).json({ error: `${runs.join(", ")} is still going`, runs });
  res.status(202).json({ ok: true });
  leave("Kestrel is starting", ENGINE_NOT_NEEDED);
});

app.use("/api/swarm", swarmRouter(swarm));

const server = app.listen(PORT, "127.0.0.1", () => console.log(`[engine] listening on http://127.0.0.1:${PORT}`));
server.once("error", (err: NodeJS.ErrnoException) => {
  console.error(`[engine] ${err.message}`);
  leave("the port is taken", err.code === "EADDRINUSE" ? ENGINE_NOT_NEEDED : 1);
});

function leave(why: string, code: number): void {
  if (leaving) return;
  leaving = true;
  console.log(`[engine] leaving: ${why}`);
  server.close();
  void Promise.all([pool.disposeAll(INTERRUPTED), swarm.shutdown()]).finally(() => process.exit(code));
}

setInterval(
  () => {
    if (open || swarm.activeRuns().length) lastUsed = Date.now();
    else if (Date.now() - lastUsed >= IDLE_MS) leave("nothing to do", ENGINE_NOT_NEEDED);
  },
  Math.min(5_000, IDLE_MS / 2),
).unref();

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => leave(sig, 0));
