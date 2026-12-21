import { Worker } from "node:worker_threads";
import type { TriggerEvent } from "../../../shared/triggers.js";

// Runs trigger checks off the bridge's event loop: one worker thread with a memory
// cap, one check at a time, and a timeout that terminates the thread, which stops even a synchronous endless loop.
// The thread limits time and memory only; check.js keeps full Node access, like any code an agent runs with bash.

/** A trigger's counters, kept by the runner and shown to its check as ctx.stats. */
export interface TriggerStats {
  runs: number;
  wakes: number;
  errors: number;
  consecutiveErrors: number;
  /** When each queued wake of the last hour happened (epoch ms): the hourly budget's ledger. */
  wakeTimes: number[];
}

export interface CheckJob {
  file: string;
  version: string;
  event: TriggerEvent;
  agentId: string;
  workspace: { id: string; path: string };
  now: number;
  state: Record<string, unknown>;
  stats: TriggerStats;
  apiUrl: string;
}

/** How one check went: what it returned and the state it left, or why it failed. `logs` are its ctx.log lines. */
export type CheckOutcome = { ok: true; result: unknown; state: unknown; logs: string[] } | { ok: false; error: string; logs: string[] };

type WorkerReply = { id: number; result: unknown; state: unknown; logs: string[] } | { id: number; error: string; logs: string[] };

export interface CheckPool {
  run(job: CheckJob): Promise<CheckOutcome>;
  close(): Promise<void>;
}

const WORKER_FILE = new URL("./check-worker.mjs", import.meta.url);

export function createCheckPool({ timeoutMs = 2000, memoryMb = 64, idleMs = 60_000, maxRuns = 200 } = {}): CheckPool {
  let worker: Worker | null = null;
  let runs = 0;
  let nextId = 0;
  let idleTimer: NodeJS.Timeout | null = null;
  const pending = new Map<number, { resolve: (o: CheckOutcome) => void; timer: NodeJS.Timeout }>();

  function failAll(error: string): void {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error, logs: [] });
    }
    pending.clear();
  }

  async function stop(reason: string): Promise<void> {
    const w = worker;
    worker = null;
    failAll(reason);
    if (w) await w.terminate().catch(() => 0);
  }

  function armIdle(): void {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (pending.size === 0) void stop("worker exited");
    }, idleMs);
    idleTimer.unref();
  }

  function spawn(): Worker {
    // execArgv: [] keeps the bridge's tsx loader out of the thread; the worker and check.js are plain JavaScript.
    const w = new Worker(WORKER_FILE, { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: memoryMb, maxYoungGenerationSizeMb: 16 } });
    w.unref();
    w.on("message", (msg: WorkerReply) => {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      armIdle();
      p.resolve("error" in msg ? { ok: false, error: msg.error, logs: msg.logs } : { ok: true, result: msg.result, state: msg.state, logs: msg.logs });
    });
    w.on("error", (err) => {
      if (worker === w) failAll(`worker error: ${err.message}`);
    });
    w.on("exit", () => {
      if (worker !== w) return;
      worker = null;
      failAll("worker exited");
    });
    runs = 0;
    return w;
  }

  return {
    async run(job) {
      // Every re-imported version of a check stays in the thread's module cache, so the thread is replaced now and then.
      if (runs >= maxRuns && pending.size === 0) await stop("worker exited");
      const w = (worker ??= spawn());
      runs++;
      const id = ++nextId;
      return new Promise<CheckOutcome>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ ok: false, error: `check timed out after ${timeoutMs}ms`, logs: [] });
          void stop("worker exited");
        }, timeoutMs);
        pending.set(id, { resolve, timer });
        w.postMessage({ ...job, id });
      });
    },
    async close() {
      if (idleTimer) clearTimeout(idleTimer);
      await stop("the trigger runner stopped");
    },
  };
}
