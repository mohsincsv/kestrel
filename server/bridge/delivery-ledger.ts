import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DeliveryPayload } from "../../shared/types.js";
import { KESTREL_HOME } from "../engine/crew.js";

// What the bridge keeps per channel session (listen-… or conv-…), in $KESTREL_HOME/deliveries/<sessionId>.json.
// `current` is how the session's prompt and tools know which delivery they are answering, and it outlives
// eviction and restarts; `settled` is what makes POST /internal/deliveries idempotent across restarts.

export interface DeliveryLedger {
  sessionId: string;
  /** The delivery the session is answering now, or answered last: the waking message, its channel and workspace. */
  current: DeliveryPayload;
  /** Ids of deliveries whose turn settled; a repeat of one is answered 2xx without running again. */
  settled: string[];
}

const DIR = join(KESTREL_HOME, "deliveries");
const ledgerFile = (sessionId: string) => join(DIR, `${sessionId.replace(/[^a-zA-Z0-9_-]/g, "")}.json`);

export function readLedger(sessionId: string): DeliveryLedger | null {
  try {
    return JSON.parse(readFileSync(ledgerFile(sessionId), "utf8")) as DeliveryLedger;
  } catch {
    return null;
  }
}

export function writeLedger(ledger: DeliveryLedger): void {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const file = ledgerFile(ledger.sessionId);
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/** The delivery a session is answering, or null for sessions no delivery started (chats, specialists, tasks). */
export function currentDelivery(sessionId: string): DeliveryPayload | null {
  return readLedger(sessionId)?.current ?? null;
}
