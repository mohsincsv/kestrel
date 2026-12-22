import type { Elite, FrontierState, RunDetail, Trajectory } from "../../../shared/swarm.js";
import { epochLabel, fmtScore } from "../../../shared/swarm-format.js";
import { elbow, placeAngle, spotsFor, type SwarmGraph, type SwarmGraphLink, type SwarmGraphNode, type SwarmGraphStatus, type Vec3 } from "./swarm-graph-model.js";

export const ISLAND_RADIUS = 4.4;
/** How many of the newest waves are drawn. Older trajectories live in the run's counts and event log. */
export const WAVES_SHOWN = 3;
const ISLAND_DISTANCE = ISLAND_RADIUS * 2 + 2.4;
const ELITE_RING = 2.1;
const TRAJECTORY_RING = 3.5;

export interface RunGraphInput {
  runId: string;
  run: RunDetail | null;
  frontier: FrontierState | null;
}

const STATE: Record<Trajectory["status"], { status: SwarmGraphStatus; word: (t: Trajectory) => string }> = {
  leased: { status: "leased", word: () => "Working" },
  expired: { status: "pruned", word: () => "Lease expired" },
  abandoned: { status: "pruned", word: () => "Given up after too many tries" },
  failed: { status: "rejected", word: (t) => `Worker failed${t.status === "failed" ? `: ${t.error}` : ""}` },
  submitted: { status: "verifying", word: () => "Submitted, waiting for the gate" },
  verifying: { status: "verifying", word: (t) => (t.status === "verifying" ? `Checking rung ${t.rung}` : "Checking") },
  pruned: { status: "pruned", word: (t) => (t.status === "pruned" ? `Pruned${t.rung === null ? "" : ` at rung ${t.rung}`}: ${t.reason.replace(/-/g, " ")}` : "Pruned") },
  passed: { status: "passed", word: () => "Passed every rung" },
  queued: { status: "passed", word: () => "In the promotion queue" },
  promoted: { status: "promoted", word: (t) => (t.status === "promoted" ? `Promoted to ${epochLabel(t.epoch)}` : "Promoted") },
  rejected: { status: "rejected", word: (t) => (t.status === "rejected" ? `Not promoted: ${t.reason.replace(/-/g, " ")}` : "Not promoted") },
};
const KEPT: (typeof STATE)["rejected"] = { status: "passed", word: (t) => `Kept on island ${t.island + 1}, behind the head` };

const stateOf = (t: Trajectory) => (t.status === "rejected" && t.kept ? KEPT : STATE[t.status]);

const results = (t: Trajectory) => ("results" in t ? t.results : []);
export const rungsPassed = (t: Trajectory) => results(t).filter((r) => r.pass).length;

const NOW_SPOTS = (runId: string, now: number) => spotsFor(`run:${runId}`, now);

export function buildRunGraph({ runId, run, frontier }: RunGraphInput, now = Date.now()): SwarmGraph {
  const nodes: SwarmGraphNode[] = [];
  const links: SwarmGraphLink[] = [];
  if (!frontier) return { nodes, links, counts: { running: 0, done: 0, failed: 0 }, extent: 0 };
  const spots = NOW_SPOTS(runId, now);
  const head = frontier.head;
  const byArtifact = new Map<string, string>([[head.artifact.id, "head"]]);
  nodes.push({
    key: "head",
    kind: "head",
    identity: "head",
    label: epochLabel(head.epoch),
    sublabel: `score ${fmtScore(head.score)}`,
    status: "promoted",
    statusWord: "Frontier head",
    position: [0, 0, 0],
    ringed: true,
  });

  const n = frontier.islands.length;
  const centers: Vec3[] = frontier.islands.map((_, k) => {
    const a = (k / n) * Math.PI * 2 - Math.PI / 2;
    return [Math.cos(a) * ISLAND_DISTANCE, 0, Math.sin(a) * ISLAND_DISTANCE];
  });
  const around = (center: Vec3, angle: number, r: number): Vec3 => [center[0] + Math.cos(angle) * r, 0, center[2] + Math.sin(angle) * r];

  frontier.islands.forEach((island, k) => {
    const center = centers[k];
    const islandKey = `island:${k}`;
    nodes.push({ key: islandKey, kind: "island", identity: islandKey, label: `Island ${k + 1}`, status: "idle", statusWord: "Island", position: center });
    const elites = island.elites.filter((e: Elite) => e.artifact.id !== head.artifact.id);
    elites.forEach((e, i) => {
      const key = `elite:${k}:${e.artifact.id.slice(0, 12)}`;
      const angle = (i / Math.max(elites.length, 1)) * Math.PI * 2 + 0.6;
      if (!byArtifact.has(e.artifact.id)) byArtifact.set(e.artifact.id, key);
      nodes.push({ key, kind: "elite", identity: e.artifact.id, label: fmtScore(e.score), status: "done", statusWord: `Elite from ${epochLabel(e.epoch)}`, position: around(center, angle, ELITE_RING) });
    });
    links.push({ key: `spoke:${k}`, from: "head", to: islandKey, points: [[0, 0.02, 0], [center[0], 0.02, center[2]]], live: false });
  });

  let running = 0;
  let done = 0;
  let failed = 0;
  const shownWaves = run?.waves.slice(-WAVES_SHOWN) ?? [];
  for (const wave of shownWaves) {
    for (const t of wave.trajectories) {
      const state = stateOf(t);
      const k = Math.min(Math.max(t.island, 0), n - 1);
      const key = `traj:${t.id}`;
      const ring = `run-island:${k}`;
      const angle = placeAngle(spots, key, ring, 0.55, now);
      const r = TRAJECTORY_RING + (wave.wave % 3) * 0.3;
      const position = around(centers[k], angle, r);
      nodes.push({ key, kind: "trajectory", identity: t.id, label: `${t.wave}.${t.index + 1}`, status: state.status, statusWord: state.word(t), position, ticks: rungsPassed(t) });
      const parentKey = byArtifact.get(t.parent.id) ?? `island:${k}`;
      const parentNode = nodes.find((x) => x.key === parentKey);
      const live = t.status === "leased" || t.status === "verifying";
      links.push({ key: `lineage:${t.id}`, from: parentKey, to: key, points: elbow(parentNode?.position ?? centers[k], position), live, tone: "lineage" });
      if (t.status === "promoted") links.push({ key: `promotion:${t.id}`, from: key, to: "head", points: [[position[0], 0.04, position[2]], [0, 0.04, 0]], live: false, tone: "promotion" });
      if (state.status === "leased" || state.status === "verifying") running++;
      else if (state.status === "passed" || state.status === "promoted") done++;
      else if (state.status === "rejected") failed++;
    }
  }
  return { nodes, links, counts: { running, done, failed }, extent: Math.max(0, ...nodes.map((x) => Math.hypot(x.position[0], x.position[2]))) + ISLAND_RADIUS };
}
