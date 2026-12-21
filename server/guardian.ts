// The guardian: kills Kestrel processes a crash left without a parent, and nothing else. A process is Kestrel's
// only when its argv[0] carries the tag a Kestrel spawn site set (`processTag`), or when it runs this repo's
// `server/kernel/kernel.py`. Environment markers were ruled out because `ps -E` shows no environment on macOS 27.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { KESTREL_HOME } from "./engine/crew.js";

export type KestrelKind = "service" | "model" | "kernel";

export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/**
 * This checkout plus this KESTREL_HOME. The owner's Kestrel and a test run can share one checkout, and neither may
 * claim the other's processes, so the id names the instance, not the folder.
 */
export function instanceId(home: string = KESTREL_HOME): string {
  return createHash("sha1").update(`${ROOT}\n${resolve(home)}`).digest("hex").slice(0, 8);
}
const INSTANCE = instanceId();
const KERNEL_SCRIPT = join(ROOT, "server", "kernel", "kernel.py");
const TAG = /^kestrel:(service|model):([0-9a-f]{8}):/;
const LAUNCHD = 1;
const KILL_GRACE_MS = 2_000;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const RUNS_KERNEL = new RegExp(`(^| )${escapeRegExp(KERNEL_SCRIPT)}( |$)`);

/** The argv[0] a spawn site gives a process so the guardian can prove it is this instance's. */
export function processTag(kind: Exclude<KestrelKind, "kernel">, name: string, instance = INSTANCE): string {
  return `kestrel:${kind}:${instance}:${name}`;
}

/** Python drops argv[0], so a kernel names its instance in its arguments instead. */
export function kernelInstanceArgs(instance = INSTANCE): string[] {
  return ["--kestrel-instance", instance];
}

export function kestrelKind(command: string, instance = INSTANCE): KestrelKind | null {
  const tag = TAG.exec(command);
  if (tag) return tag[2] === instance ? (tag[1] as KestrelKind) : null;
  return RUNS_KERNEL.test(command) && command.includes(`--kestrel-instance ${instance}`) ? "kernel" : null;
}

/** Kestrel processes whose parent is gone (macOS hands orphans to launchd, pid 1). */
export function orphansToReap(rows: ProcessRow[]): Array<ProcessRow & { kind: KestrelKind }> {
  const out: Array<ProcessRow & { kind: KestrelKind }> = [];
  for (const row of rows) {
    const kind = row.ppid === LAUNCHD ? kestrelKind(row.command) : null;
    if (kind) out.push({ ...row, kind });
  }
  return out;
}

export function listProcesses(): ProcessRow[] {
  const uid = process.getuid?.();
  const out = execFileSync("ps", ["-axww", "-o", "pid=,ppid=,pgid=,uid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const rows: ProcessRow[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m && Number(m[4]) === uid) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: m[5] });
  }
  return rows;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function signal(target: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, sig);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function killGroup(pgid: number): void {
  signal(-pgid, "SIGKILL");
}

/** SIGTERM to the process group `pgid`, SIGKILL to whatever is left after `graceMs`. Resolves once the group is empty. */
export async function stopGroup(pgid: number, graceMs: number): Promise<void> {
  if (!signal(-pgid, "SIGTERM")) return;
  for (const until = Date.now() + graceMs; Date.now() < until; await sleep(50)) if (!signal(-pgid, 0)) return;
  signal(-pgid, "SIGKILL");
  for (const until = Date.now() + 1_000; Date.now() < until; await sleep(50)) if (!signal(-pgid, 0)) return;
}

async function reap(row: ProcessRow & { kind: KestrelKind }, log: (line: string) => void): Promise<void> {
  log(`guardian: stopping orphaned ${row.kind} pid ${row.pid} (${row.command.slice(0, 160)})`);
  if (row.pgid === row.pid) return stopGroup(row.pid, KILL_GRACE_MS);
  if (!signal(row.pid, "SIGTERM")) return;
  for (const until = Date.now() + KILL_GRACE_MS; Date.now() < until; await sleep(50)) if (!signal(row.pid, 0)) return;
  const now = listProcesses().find((r) => r.pid === row.pid);
  if (now && now.command === row.command) signal(row.pid, "SIGKILL");
}

export async function sweepOrphans(log: (line: string) => void): Promise<number> {
  const targets = orphansToReap(listProcesses());
  await Promise.all(targets.map((row) => reap(row, log)));
  return targets.length;
}

/** Sweeps once (awaited, so a crashed run's servers free their ports first), then every `intervalMs`. Returns `stop`. */
export async function startGuardian(opts: { intervalMs: number; log: (line: string) => void }): Promise<() => void> {
  await sweepOrphans(opts.log);
  let sweeping = false;
  const timer = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    sweepOrphans(opts.log)
      .catch((err) => opts.log(`guardian: sweep failed: ${err instanceof Error ? err.message : err}`))
      .finally(() => (sweeping = false));
  }, opts.intervalMs);
  return () => clearInterval(timer);
}
