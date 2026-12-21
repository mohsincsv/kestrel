import type { Delivery } from "../../shared/types.js";
import { claimNext, deliveryPayload, markCompleted, markFailed, markRetry, requeueOrphans } from "./deliveries.js";

export interface DispatcherConfig {
  url: string;
  intervalMs: number;
  concurrency: number;
  /** Attempts before a delivery that keeps failing in a retryable way is marked failed. */
  maxAttempts: number;
  /** First retry delay; doubles per attempt up to a minute. */
  backoffMs: number;
  /** The bridge answers when the delivery's turn has finished, so this bounds one agent turn. */
  timeoutMs: number;
}

export function dispatcherConfig(bridgePort: number): DispatcherConfig {
  const env = process.env;
  const num = (key: string, fallback: number): number => {
    const value = Number(env[key]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    url: env.KESTREL_DELIVERY_URL || `http://127.0.0.1:${bridgePort}/internal/deliveries`,
    intervalMs: num("KESTREL_DISPATCH_INTERVAL_MS", 500),
    concurrency: num("KESTREL_DISPATCH_CONCURRENCY", 2),
    maxAttempts: num("KESTREL_DISPATCH_MAX_ATTEMPTS", 5),
    backoffMs: num("KESTREL_DISPATCH_BACKOFF_MS", 2000),
    timeoutMs: num("KESTREL_DISPATCH_TIMEOUT_MS", 10 * 60_000),
  };
}

type Outcome = { kind: "done" } | { kind: "retry"; error: string } | { kind: "fail"; error: string };

// 404 counts as "not ready yet": the bridge may predate /internal/deliveries or still be starting.
const RETRYABLE_STATUS = new Set([404, 408, 425, 429]);

async function deliver(cfg: DispatcherConfig, delivery: Delivery): Promise<Outcome> {
  let payload: string;
  try {
    payload = JSON.stringify(deliveryPayload(delivery));
  } catch (err) {
    return { kind: "fail", error: err instanceof Error ? err.message : String(err) };
  }
  try {
    const res = await fetch(cfg.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    const text = await res.text().catch(() => "");
    if (res.ok) return { kind: "done" };
    const error = `bridge answered ${res.status}${text ? `: ${text.slice(0, 300)}` : ""}`;
    return res.status >= 500 || RETRYABLE_STATUS.has(res.status) ? { kind: "retry", error } : { kind: "fail", error };
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause?.code;
    return { kind: "retry", error: `bridge unreachable: ${cause ?? (err instanceof Error ? err.message : String(err))}` };
  }
}

function settle(cfg: DispatcherConfig, delivery: Delivery, outcome: Outcome): void {
  if (outcome.kind === "done") markCompleted(delivery.id);
  else if (outcome.kind === "retry" && delivery.attempts < cfg.maxAttempts) {
    markRetry(delivery.id, outcome.error, Math.min(cfg.backoffMs * 2 ** (delivery.attempts - 1), 60_000));
  } else markFailed(delivery.id, outcome.error);
}

export function startDispatcher(cfg: DispatcherConfig): void {
  requeueOrphans();
  let inFlight = 0;
  const tick = (): void => {
    while (inFlight < cfg.concurrency) {
      const delivery = claimNext();
      if (!delivery) return;
      inFlight++;
      void deliver(cfg, delivery)
        .then((outcome) => settle(cfg, delivery, outcome))
        .catch((err) => console.error(`[kestrel-api] delivery ${delivery.id} could not be settled`, err))
        .finally(() => {
          inFlight--;
          tick();
        });
    }
  };
  setInterval(tick, cfg.intervalMs);
}
