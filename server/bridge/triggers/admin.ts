import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Express, Request, Response } from "express";
import { TRIGGER_FILE_MAX_BYTES, TRIGGER_NAME, type TriggerFiles, type TriggerLogEntry, type TriggerSettings, type TriggersPage, type TriggerView } from "../../../shared/triggers.js";
import type { Workspace } from "../../../shared/types.js";
import { readRoster } from "../../engine/crew.js";
import { getWorkspace } from "../../store.js";
import { discoverTriggers, parseTriggerMeta, type TriggerDefinition, type TriggerEntry, withEnabled } from "./definition.js";
import { HOUR_MS, PAUSE_AFTER_ERRORS, TRIGGER_LOG, TRIGGER_LOG_OLD, type TriggerRunner, type TriggerState, triggerStateFile } from "./runner.js";

// The Heartbeat tab's routes. They list one agent's triggers with what the runner did
// with them, and write exactly two files, TRIGGER.md and check.js, inside a trigger folder of a crew agent. TRIGGER.md
// must pass the runner's own parser before it is written, so the tab never leaves a trigger the runner would refuse.

const FILES = { meta: "TRIGGER.md", check: "check.js" } as const;
type FileKey = keyof typeof FILES;
const LOG_TAIL_BYTES = 512 * 1024;
const LOG_LIMIT = 50;

class RouteError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** One trigger folder, resolved and checked: inside its workspace, with no symbolic link on the way. */
interface Place {
  ws: Workspace;
  agentId: string;
  name: string;
  dir: string;
}

const triggersDir = (ws: Workspace, agentId: string) => join(ws.path, ".kestrel", "agents", agentId, "triggers");

function crew(): Set<string> {
  const roster = readRoster();
  return new Set([roster.lead.id, ...roster.specialists.map((s) => s.id)]);
}

function workspaceOf(id: string): Workspace {
  const ws = getWorkspace(id);
  if (!ws) throw new RouteError(404, "Workspace not found");
  return ws;
}

/** Refuses a path whose existing parts below `base` include a symbolic link, so a write can't land outside the workspace. */
function refuseLinks(base: string, parts: string[]): void {
  for (let i = 1; i <= parts.length; i++) {
    let link: boolean;
    try {
      link = lstatSync(join(base, ...parts.slice(0, i))).isSymbolicLink();
    } catch {
      return;
    }
    if (link) throw new RouteError(400, `${parts.slice(0, i).join("/")} is a symbolic link; Kestrel writes only real trigger folders`);
  }
}

/** A trigger folder that exists (`existing`), or one a valid name may create (`new`). */
function place(workspaceId: string, agentId: string, name: string, mode: "existing" | "new"): Place {
  const ws = workspaceOf(workspaceId);
  if (!crew().has(agentId)) throw new RouteError(400, `${agentId} is not on the crew`);
  const folders = existsSync(triggersDir(ws, agentId)) ? readdirSync(triggersDir(ws, agentId)) : [];
  if (mode === "new") {
    if (!TRIGGER_NAME.test(name)) throw new RouteError(400, `"${name}" is not a heartbeat name: use lowercase letters, digits and hyphens, at most 80, starting with a letter or digit`);
    if (folders.includes(name)) throw new RouteError(409, "A heartbeat with this name already exists");
  } else if (!folders.includes(name)) {
    throw new RouteError(404, `${agentId} has no heartbeat named "${name}"`);
  }
  const parts = [".kestrel", "agents", agentId, "triggers", name];
  refuseLinks(ws.path, parts);
  for (const file of Object.values(FILES)) refuseLinks(ws.path, [...parts, file]);
  return { ws, agentId, name, dir: join(ws.path, ...parts) };
}

/** A file's content as the request sent it, or null when the request left it out. */
function content(body: Record<string, unknown>, key: FileKey): string | null {
  const value = body[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new RouteError(400, `${key} must be the text of ${FILES[key]}`);
  if (Buffer.byteLength(value) > TRIGGER_FILE_MAX_BYTES) throw new RouteError(400, `${FILES[key]} is larger than 256 KB`);
  if (key === "check" && !value.trim()) throw new RouteError(400, "check.js is empty: it must export async function check(event, ctx)");
  if (key === "meta") {
    try {
      parseTriggerMeta(value);
    } catch (err) {
      throw new RouteError(400, `TRIGGER.md: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return value;
}

/** Writes beside the file and renames over it, so the runner never reads half a file. */
function writeAtomic(dir: string, file: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${file}.${randomUUID()}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, join(dir, file));
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** The last `LOG_TAIL_BYTES` of a log file as entries, oldest first; a line cut by the tail is skipped. */
function logTail(file: string): TriggerLogEntry[] {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return [];
  }
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    return buf
      .toString("utf8")
      .split("\n")
      .flatMap((line) => {
        try {
          return line.trim() ? [JSON.parse(line) as TriggerLogEntry] : [];
        } catch {
          return [];
        }
      });
  } finally {
    closeSync(fd);
  }
}

function readState(workspaceId: string, agentId: string, name: string): TriggerState | null {
  const raw = readText(triggerStateFile(workspaceId, agentId, name));
  try {
    return raw ? (JSON.parse(raw) as TriggerState) : null;
  } catch {
    return null;
  }
}

const mtimeOf = (file: string): number | null => {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
};

const settingsOf = (d: TriggerDefinition): TriggerSettings => ({
  on: d.on,
  everyMs: d.everyMs,
  enabled: d.enabled,
  includeSelf: d.includeSelf,
  maxWakesPerHour: d.maxWakesPerHour,
  description: d.description,
});

function viewOf(ws: Workspace, entry: TriggerEntry, log: TriggerLogEntry[]): TriggerView {
  const agentId = entry.ok ? entry.def.agentId : entry.agentId;
  const name = entry.ok ? entry.def.name : entry.name;
  const dir = join(triggersDir(ws, agentId), name);
  const [metaAt, checkAt] = [mtimeOf(join(dir, FILES.meta)), mtimeOf(join(dir, FILES.check))];
  const newest = Math.max(metaAt ?? 0, checkAt ?? 0);
  const state = readState(ws.id, agentId, name);
  const now = Date.now();
  const version = entry.ok ? entry.def.version : entry.version;
  return {
    agentId,
    name,
    hasMeta: metaAt !== null,
    hasCheck: checkAt !== null,
    modifiedAt: newest ? new Date(newest).toISOString() : null,
    settings: entry.ok ? settingsOf(entry.def) : null,
    refused: entry.ok ? null : entry.reason,
    runner: state && {
      wakesThisHour: state.stats.wakeTimes.filter((t) => now - t < HOUR_MS).length,
      runs: state.stats.runs,
      errors: state.stats.errors,
      consecutiveErrors: state.stats.consecutiveErrors,
      paused: entry.ok && state.version === version && state.stats.consecutiveErrors >= PAUSE_AFTER_ERRORS,
      lastTickAt: state.lastTickAt ? new Date(state.lastTickAt).toISOString() : null,
    },
    last: log.filter((l) => l.agent === agentId && l.trigger === name).at(-1) ?? null,
  };
}

/** One agent's triggers (or every agent's, without `agentId`) and their recent decisions, newest first. */
function page(ws: Workspace, agentId: string | null, runnerOn: boolean): TriggersPage {
  const mine = (agent: string) => !agentId || agent === agentId;
  const log = [...logTail(TRIGGER_LOG_OLD), ...logTail(TRIGGER_LOG)].filter((l) => l.workspace === ws.id && mine(l.agent));
  const triggers = discoverTriggers(ws.path, crew())
    .filter((e) => mine(e.ok ? e.def.agentId : e.agentId))
    .map((e) => viewOf(ws, e, log));
  return { triggers, log: log.slice(-LOG_LIMIT).reverse(), runnerOn };
}

function viewAt(p: Place): TriggerView {
  const entry = discoverTriggers(p.ws.path, crew()).find((e) => (e.ok ? e.def.agentId === p.agentId && e.def.name === p.name : e.agentId === p.agentId && e.name === p.name));
  if (!entry) throw new RouteError(500, `the heartbeat ${p.name} was written but discovery did not find it`);
  return viewOf(p.ws, entry, logTail(TRIGGER_LOG).filter((l) => l.workspace === p.ws.id));
}

export function registerTriggerRoutes(app: Express, runner: TriggerRunner | null): void {
  const route =
    (handle: (req: Request) => { status?: number; body: unknown }) =>
    (req: Request, res: Response): void => {
      try {
        const { status = 200, body } = handle(req);
        res.status(status).json(body);
      } catch (err) {
        res.status(err instanceof RouteError ? err.status : 500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    };
  const placeOf = (req: Request) => place(String(req.params.id), String(req.params.agentId), String(req.params.name), "existing");
  const written = (p: Place) => {
    runner?.refresh(p.ws.id);
    return viewAt(p);
  };

  app.get(
    "/api/workspaces/:id/triggers",
    route((req) => ({ body: page(workspaceOf(String(req.params.id)), req.query.agent ? String(req.query.agent) : null, runner !== null) })),
  );

  app.post(
    "/api/workspaces/:id/triggers",
    route((req) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const p = place(String(req.params.id), String(body.agentId ?? ""), String(body.name ?? ""), "new");
      const meta = content(body, "meta");
      const check = content(body, "check");
      if (meta === null || check === null) throw new RouteError(400, "A new heartbeat needs both meta (TRIGGER.md) and check (check.js)");
      writeAtomic(p.dir, FILES.check, check);
      writeAtomic(p.dir, FILES.meta, meta);
      return { status: 201, body: { trigger: written(p) } };
    }),
  );

  app.get(
    "/api/workspaces/:id/triggers/:agentId/:name",
    route((req) => {
      const p = placeOf(req);
      const files: TriggerFiles = { meta: readText(join(p.dir, FILES.meta)), check: readText(join(p.dir, FILES.check)) };
      return { body: { files } };
    }),
  );

  app.put(
    "/api/workspaces/:id/triggers/:agentId/:name",
    route((req) => {
      const p = placeOf(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const meta = content(body, "meta");
      const check = content(body, "check");
      if (meta === null && check === null) throw new RouteError(400, "Send meta (TRIGGER.md), check (check.js), or both");
      if (check !== null) writeAtomic(p.dir, FILES.check, check);
      if (meta !== null) writeAtomic(p.dir, FILES.meta, meta);
      return { body: { trigger: written(p) } };
    }),
  );

  app.patch(
    "/api/workspaces/:id/triggers/:agentId/:name",
    route((req) => {
      const p = placeOf(req);
      const enabled = (req.body as Record<string, unknown> | undefined)?.enabled;
      if (typeof enabled !== "boolean") throw new RouteError(400, "enabled must be true or false");
      const current = readText(join(p.dir, FILES.meta));
      if (current === null) throw new RouteError(400, "This heartbeat has no TRIGGER.md to switch on or off");
      let next: string;
      try {
        next = withEnabled(current, enabled);
        parseTriggerMeta(next);
      } catch (err) {
        throw new RouteError(400, `TRIGGER.md: ${err instanceof Error ? err.message : String(err)}. Fix it before switching the heartbeat ${enabled ? "on" : "off"}.`);
      }
      writeAtomic(p.dir, FILES.meta, next);
      return { body: { trigger: written(p) } };
    }),
  );

  app.delete(
    "/api/workspaces/:id/triggers/:agentId/:name",
    route((req) => {
      const p = placeOf(req);
      rmSync(p.dir, { recursive: true, force: true });
      runner?.refresh(p.ws.id);
      return { body: { ok: true } };
    }),
  );
}
