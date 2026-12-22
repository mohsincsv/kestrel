import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SwarmEvent } from "../../shared/swarm.js";
import { KESTREL_HOME } from "../engine/crew.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const URL_BASE = `http://127.0.0.1:${Number(process.env.KESTREL_BRIDGE_PORT) || 4178}`;
const START_TIMEOUT_MS = 45_000;

/** The engine said no, or could not be reached. The message is for whoever typed the command. */
export class EngineError extends Error {}

interface Health {
  role: "bridge" | "engine";
  home: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** What answers on the engine's port, or null when nothing does. */
async function health(): Promise<Health | null> {
  let res: Response;
  try {
    res = await fetch(`${URL_BASE}/api/health`, { signal: AbortSignal.timeout(2_000) });
  } catch {
    return null;
  }
  const body = (await res.json().catch(() => null)) as Partial<Health> | null;
  if (body?.role !== "bridge" && body?.role !== "engine") throw new EngineError(`${URL_BASE} is in use by something that is not Kestrel. Set KESTREL_BRIDGE_PORT to a free port.`);
  if (body.home !== KESTREL_HOME) throw new EngineError(`the Kestrel on ${URL_BASE} works in ${body.home ?? "another home"}, not in ${KESTREL_HOME}. Set KESTREL_HOME or KESTREL_BRIDGE_PORT so they match.`);
  return body as Health;
}

/** Starts the engine on its own in the background, where it outlives this command and leaves when it has been idle for a while. */
async function start(): Promise<Health> {
  const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "server", "supervisor.ts"), "--engine"], { cwd: ROOT, detached: true, stdio: "ignore" });
  let gone: number | null | undefined;
  child.once("exit", (code) => (gone = code));
  child.once("error", () => (gone = null));
  child.unref();
  for (const until = Date.now() + START_TIMEOUT_MS; Date.now() < until; await sleep(150)) {
    const up = await health();
    if (up) return up;
    if (gone !== undefined && gone !== 0) break;
  }
  throw new EngineError(`the engine did not start. What it said is in ${join(KESTREL_HOME, "logs", "engine.log")}`);
}

/** The swarm engine over HTTP: the workbench's when Kestrel is open, one started for the occasion when it is not. */
export class EngineClient {
  private constructor(readonly host: "bridge" | "engine") {}

  static async connect(onStart?: () => void): Promise<EngineClient> {
    const up = await health();
    if (up) return new EngineClient(up.role);
    onStart?.();
    return new EngineClient((await start()).role);
  }

  async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${URL_BASE}/api/swarm${path}`, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    } catch (err) {
      throw new EngineError(`the engine stopped answering (${reason(err)}). Run the command again to reach it.`);
    }
    const json = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new EngineError(json.error ?? `the engine answered ${res.status}`);
    return json;
  }

  /** A run's events after `after`: what already happened, then live, until the run stops or `signal` aborts. */
  async *events(runId: string, after: number, signal?: AbortSignal): AsyncGenerator<SwarmEvent> {
    try {
      const res = await fetch(`${URL_BASE}/api/swarm/runs/${encodeURIComponent(runId)}/events?after=${after}`, { signal });
      if (!res.ok || !res.body) throw new EngineError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `the engine answered ${res.status}`);
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const data = buffer.slice(0, end).split("\n").find((line) => line.startsWith("data: "));
          buffer = buffer.slice(end + 2);
          if (data) yield JSON.parse(data.slice(6)) as SwarmEvent;
        }
      }
    } catch (err) {
      if (signal?.aborted) return;
      throw err instanceof EngineError ? err : new EngineError(`the engine stopped answering (${reason(err)})`);
    }
  }
}
