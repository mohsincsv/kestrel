import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export class EngineLockedError extends Error {}

interface LockRecord {
  pid: number;
  /** The owner's process start time as `ps` prints it, which tells a live owner from a new process that reused its pid. */
  started: string;
  token: string;
}

const held = new Map<string, string>();
let exitHook = false;

function startTime(pid: number): string | null {
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 3000 }).trim() || null;
  } catch {
    return null;
  }
}

function owned(file: string, rec: LockRecord): boolean {
  if (rec.pid === process.pid) return held.get(file) === rec.token;
  try {
    process.kill(rec.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  if (!rec.started) return true;
  const now = startTime(rec.pid);
  return now === null || now === rec.started;
}

/** Whether a process is alive, or cannot be told from one. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Takes a lock whose owner is gone. One starter at a time may do it, decided by creating a guard file nobody else can create, and
 * the lock is read again under the guard, so two starters cannot both remove a lock and then each create one.
 */
function takeOver(file: string, stale: LockRecord | null, rec: LockRecord): boolean {
  const guard = `${file}.takeover`;
  try {
    writeFileSync(guard, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const holder = Number(readFileSync(guard, "utf8").trim());
    if (Number.isInteger(holder) && alive(holder)) return false;
    try {
      unlinkSync(guard);
    } catch {
      // another starter removed it
    }
    return false;
  }
  try {
    const now = read(file);
    if (now && (now.token !== stale?.token || owned(file, now))) return false;
    if (!now && existsSync(file) && Date.now() - statSync(file).mtimeMs < 2000) return false;
    try {
      unlinkSync(file);
    } catch {
      // already gone
    }
    writeFileSync(file, JSON.stringify(rec), { flag: "wx", mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    try {
      unlinkSync(guard);
    } catch {
      // already removed
    }
  }
}

function read(file: string): LockRecord | null {
  try {
    const rec = JSON.parse(readFileSync(file, "utf8")) as Partial<LockRecord>;
    return typeof rec.pid === "number" && typeof rec.started === "string" && typeof rec.token === "string" ? (rec as LockRecord) : null;
  } catch {
    return null;
  }
}

/**
 * Takes the lock on an engine home: one process owns it, so two Kestrels cannot both mark each other's runs interrupted or spend
 * from one ledger. A lock whose owner is gone, or whose pid now belongs to another process, is taken over. Returns the release.
 */
export function acquireEngineLock(file: string, home: string): () => void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const token = randomBytes(8).toString("hex");
  const rec: LockRecord = { pid: process.pid, started: startTime(process.pid) ?? "", token };
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(file, JSON.stringify(rec), { flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const other = read(file);
      if (other && owned(file, other)) throw new EngineLockedError(`${home} is already in use by Kestrel process ${other.pid}; stop it first`);
      if (takeOver(file, other, rec)) break;
      if (attempt > 100) throw new EngineLockedError(`could not take the lock ${file}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  held.set(file, token);
  const release = () => {
    if (held.get(file) !== token) return;
    held.delete(file);
    if (read(file)?.token === token) {
      try {
        unlinkSync(file);
      } catch {
        // already removed
      }
    }
  };
  if (!exitHook) {
    exitHook = true;
    process.on("exit", () => {
      for (const f of [...held.keys()]) {
        try {
          unlinkSync(f);
        } catch {
          // already removed
        }
      }
    });
  }
  return release;
}
