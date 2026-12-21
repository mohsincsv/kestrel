import type { CrewRun, CrewRunStatus } from "../../../shared/types.js";

// The swarm graph's model: one chat's lead in the middle, the specialist runs and tasks it
// started on rings around it, and the files it just touched on an inner ring. Pure apart from remembering where each
// node went, so the stage only draws it.

export type Vec3 = [number, number, number];

/** A crew node's five states, then a run's trajectory states; each has a colour on the stage. */
export type SwarmGraphStatus = "running" | "paused" | "failed" | "done" | "idle" | "leased" | "verifying" | "passed" | "pruned" | "rejected" | "promoted";
/** The crew view's kinds, then the run view's: the frontier head, an island, an elite and one trajectory. */
export type SwarmGraphNodeKind = "lead" | "specialist" | "task" | "file" | "head" | "island" | "elite" | "trajectory";

export interface SwarmGraphNode {
  key: string;
  kind: SwarmGraphNodeKind;
  /** Picks the unit's silhouette; a file's path for files. */
  identity: string;
  label: string;
  sublabel?: string;
  status: SwarmGraphStatus;
  /** The word under the label ("Running", "Queued", "Needs you"). */
  statusWord: string;
  position: Vec3;
  /** The session whose transcript a click opens. */
  sessionId?: string;
  /** Run view: the rungs a trajectory has passed, 0 to 3, drawn as emerald ticks. */
  ticks?: number;
  /** Run view: drawn at this size relative to a crew unit. */
  scale?: number;
  /** Run view: the head is ringed in amber. */
  ringed?: boolean;
}

export interface SwarmGraphLink {
  key: string;
  from: string;
  to: string;
  points: Vec3[];
  live: boolean;
  /** Run view: a lineage edge runs parent to child, a promotion edge runs from a winner to the head. */
  tone?: "lineage" | "promotion";
}

export interface SwarmGraph {
  nodes: SwarmGraphNode[];
  links: SwarmGraphLink[];
  counts: { running: number; done: number; failed: number };
  /** The farthest node from the lead, which sets how far back the camera starts. */
  extent: number;
}

export interface FileTouch {
  path: string;
  action: "Edit" | "Write";
}

export interface LeadState {
  agentId: string;
  name: string;
  status: SwarmGraphStatus;
  statusWord: string;
  activity?: string;
}

export interface SwarmGraphInput {
  chatId: string;
  lead: LeadState;
  runs: CrewRun[];
  files: FileTouch[];
  nameOf: (agentId: string) => string;
}

const RUN_STATUS: Record<CrewRunStatus, { status: SwarmGraphStatus; word: string }> = {
  queued: { status: "paused", word: "Queued" },
  running: { status: "running", word: "Running" },
  completed: { status: "done", word: "Complete" },
  failed: { status: "failed", word: "Failed" },
  stopped: { status: "paused", word: "Stopped" },
  skipped: { status: "done", word: "Skipped" },
};

/** Finished runs drawn per kind, newest kept; live ones are always drawn. */
const FINISHED_SHOWN = 6;
const FILES_SHOWN = 8;
const CORNER = 1.4;

/** Which ring a node sits on; nodes on one ring keep their distance from each other. */
type Ring = string;

interface Spot {
  angle: number;
  ring: Ring;
  seen: number;
}

/** Where each chat's nodes went, so a node keeps its place while others come and go. */
const spots = new Map<string, Map<string, Spot>>();
const SPOT_TTL_MS = 60_000;
const CHATS_REMEMBERED = 16;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

export function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return (h % 10_000) / 10_000;
}

export function spotsFor(chatId: string, now: number): Map<string, Spot> {
  let map = spots.get(chatId);
  if (map) spots.delete(chatId);
  else map = new Map();
  spots.set(chatId, map);
  if (spots.size > CHATS_REMEMBERED) spots.delete(spots.keys().next().value as string);
  for (const [key, spot] of map) if (now - spot.seen > SPOT_TTL_MS) map.delete(key);
  return map;
}

function angleGap(a: number, b: number): number {
  const d = Math.abs(a - b) % (Math.PI * 2);
  return Math.min(d, Math.PI * 2 - d);
}

/** A remembered angle, or a new one at least `minGap` from its ring's neighbours, stepping by the golden angle. */
export function placeAngle(map: Map<string, Spot>, key: string, ring: Ring, minGap: number, now: number): number {
  const known = map.get(key);
  if (known) {
    known.seen = now;
    return known.angle;
  }
  const taken = [...map.values()].filter((s) => s.ring === ring).map((s) => s.angle);
  let angle = hash(key) * Math.PI * 2;
  for (let i = 0; i < 24 && taken.some((t) => angleGap(t, angle) < minGap); i++) angle += GOLDEN;
  map.set(key, { angle, ring, seen: now });
  return angle;
}

/** A floor path from parent to child: out along x, round the corner, then along z, as a polyline. */
export function elbow(from: Vec3, to: Vec3, y = 0.02): Vec3[] {
  const [x0, , z0] = from;
  const [x1, , z1] = to;
  if (Math.abs(x1 - x0) < 0.01 || Math.abs(z1 - z0) < 0.01) return [[x0, y, z0], [x1, y, z1]];
  const r = Math.min(CORNER, Math.abs(x1 - x0) / 2, Math.abs(z1 - z0) / 2);
  const sx = Math.sign(x1 - x0);
  const sz = Math.sign(z1 - z0);
  const a: Vec3 = [x1 - sx * r, y, z0];
  const b: Vec3 = [x1, y, z0 + sz * r];
  const curve: Vec3[] = [];
  for (let i = 1; i < 8; i++) {
    const t = i / 8;
    const u = 1 - t;
    curve.push([u * u * a[0] + 2 * u * t * x1 + t * t * b[0], y, u * u * a[2] + 2 * u * t * z0 + t * t * b[2]]);
  }
  return [[x0, y, z0], a, ...curve, b, [x1, y, z1]];
}

function newestFinished<T extends { status: CrewRunStatus; createdAt: string }>(runs: T[]): T[] {
  const live = runs.filter((r) => r.status === "running" || r.status === "queued");
  const done = runs.filter((r) => r.status !== "running" && r.status !== "queued").slice(-FINISHED_SHOWN);
  return [...live, ...done].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function oneLine(text: string, max = 48): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function buildSwarmGraph({ chatId, lead, runs, files, nameOf }: SwarmGraphInput, now = Date.now()): SwarmGraph {
  const map = spotsFor(chatId, now);
  const leadNode: SwarmGraphNode = {
    key: "lead",
    kind: "lead",
    identity: lead.agentId,
    label: lead.name,
    sublabel: lead.activity,
    status: lead.status,
    statusWord: lead.statusWord,
    position: [0, 0, 0],
  };
  const specialists = newestFinished(runs.filter((r) => r.kind === "specialist"));
  const tasks = newestFinished(runs.filter((r) => r.kind === "task"));
  const shownFiles = files.slice(-FILES_SHOWN);

  const crewRadius = Math.max(9, (specialists.length * 6.5) / (Math.PI * 2));
  const taskRadius = crewRadius + 7;
  const fileRadius = crewRadius * 0.55;

  const nodes: SwarmGraphNode[] = [leadNode];
  const links: SwarmGraphLink[] = [];
  const place = (key: string, ring: Ring, radius: number, count: number): Vec3 => {
    const minGap = Math.min(0.9, (Math.PI * 2) / Math.max(count + 1, 2));
    const angle = placeAngle(map, key, ring, minGap, now);
    const r = radius + (hash(`${key}:r`) - 0.5) * 1.6;
    return [Math.cos(angle) * r, 0, Math.sin(angle) * r];
  };
  const attach = (node: SwarmGraphNode, live: boolean) => {
    nodes.push(node);
    links.push({ key: `link:${node.key}`, from: "lead", to: node.key, points: elbow(leadNode.position, node.position), live });
  };

  for (const run of specialists) {
    const { status, word } = RUN_STATUS[run.status];
    attach(
      {
        key: `run:${run.id}`,
        kind: "specialist",
        identity: run.agentId,
        label: nameOf(run.agentId),
        sublabel: oneLine(run.brief),
        status,
        statusWord: word,
        position: place(`run:${run.id}`, "crew", crewRadius, specialists.length),
        sessionId: run.sessionId,
      },
      status === "running",
    );
  }
  for (const run of tasks) {
    const { status, word } = RUN_STATUS[run.status];
    attach(
      {
        key: `task:${run.id}`,
        kind: "task",
        identity: run.agentId,
        label: `Task ${run.kind === "task" ? oneLine(run.taskId, 22) : run.id}`,
        sublabel: `${nameOf(run.agentId)} · ${oneLine(run.brief.replace(/^Task "[^"]*":\s*/, ""), 40)}`,
        status,
        statusWord: word,
        position: place(`task:${run.id}`, "task", taskRadius, tasks.length),
        sessionId: run.sessionId,
      },
      status === "running",
    );
  }
  shownFiles.forEach((file, i) => {
    attach(
      {
        key: `file:${file.path}`,
        kind: "file",
        identity: file.path,
        label: file.path.split("/").pop() || file.path,
        sublabel: file.action,
        status: "idle",
        statusWord: file.action,
        position: place(`file:${file.path}`, "file", fileRadius, shownFiles.length),
      },
      lead.status === "running" && i === shownFiles.length - 1,
    );
  });

  const crew = nodes.filter((n) => n.kind !== "file");
  return {
    nodes,
    links,
    counts: {
      running: crew.filter((n) => n.status === "running").length,
      done: crew.filter((n) => n.status === "done").length,
      failed: crew.filter((n) => n.status === "failed").length,
    },
    extent: Math.max(0, ...nodes.map((n) => Math.hypot(n.position[0], n.position[2]))),
  };
}
