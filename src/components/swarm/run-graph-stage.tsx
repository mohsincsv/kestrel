import { useMemo } from "react";
import type { FrontierState, RunDetail } from "../../../shared/swarm.js";
import { Badge, Dot } from "../ui/button.js";
import { epochLabel } from "../../../shared/swarm-format.js";
import { GraphCanvas } from "./graph-canvas.js";
import { buildRunGraph, WAVES_SHOWN } from "./run-graph-model.js";

export interface RunGraphStageProps {
  runId: string;
  run: RunDetail | null;
  frontier: FrontierState | null;
  onSelect: (trajectoryId: string) => void;
}

const LEGEND: Array<{ label: string; color: string }> = [
  { label: "Leased", color: "var(--accent-amber)" },
  { label: "Verifying", color: "var(--data-ink)" },
  { label: "Passed", color: "var(--accent-emerald)" },
  { label: "Pruned", color: "var(--muted-foreground)" },
  { label: "Rejected", color: "var(--accent-red)" },
];

export default function RunGraphStage({ runId, run, frontier, onSelect }: RunGraphStageProps) {
  const graph = useMemo(() => buildRunGraph({ runId, run, frontier }), [runId, run, frontier]);
  const live = run?.status === "running";
  const drawn = graph.nodes.filter((n) => n.kind === "trajectory").length;
  const total = run?.waves.reduce((n, w) => n + w.trajectories.length, 0) ?? 0;
  return (
    <GraphCanvas graph={graph} graphId={runId} onOpen={(node) => node.kind === "trajectory" && onSelect(node.identity)}>
      <div className="pointer-events-none absolute left-3 top-3">
        <div className="k-wash rounded-overlay px-3.5 py-2.5">
          <div className="flex items-center gap-2">
            <span className="k-heading-sm text-foreground">Swarm graph</span>
            <Badge tone={live ? "active" : "neutral"}>
              <Dot tone={live ? "active" : "idle"} live={live} />
              {live ? "Live" : "Stopped"}
            </Badge>
            {frontier && <span className="k-epoch">{epochLabel(frontier.head.epoch)}</span>}
          </div>
          <div data-swarm-counts className="mt-0.5 flex items-center gap-3 text-micro k-num">
            <span className="text-frontier-ink">{graph.counts.running} working</span>
            <span className="text-verifier-ink">{graph.counts.done} passed</span>
            {graph.counts.failed > 0 && <span className="text-fault-ink">{graph.counts.failed} rejected</span>}
          </div>
        </div>
      </div>
      <div className="pointer-events-none absolute bottom-3 left-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-chip bg-surface-1/80 px-2.5 py-1.5 text-micro text-muted-foreground backdrop-blur">
        {LEGEND.map((l) => (
          <span key={l.label} className="inline-flex items-center gap-1.5">
            <span className="size-1.5 rounded-full" style={{ background: l.color }} />
            {l.label}
          </span>
        ))}
      </div>
      <div className="k-wash pointer-events-none absolute right-3 top-3 hidden h-[26px] items-center rounded-full px-3 text-micro text-muted-foreground @min-[40rem]:flex">
        Drag to orbit · Scroll to zoom · The newest {WAVES_SHOWN} waves are drawn{total > drawn ? `, ${total - drawn} older hidden` : ""}
      </div>
      {!frontier && (
        <div className="pointer-events-none absolute inset-x-0 top-20 flex justify-center">
          <div className="k-wash flex animate-rise-in flex-col items-center gap-1 rounded-overlay px-8 py-6 text-center">
            <span className="k-heading text-foreground">Verifying the seed</span>
            <span className="max-w-[360px] text-body leading-6 text-muted-foreground">The graph appears once the seed has passed the three rungs and become the first head.</span>
          </div>
        </div>
      )}
    </GraphCanvas>
  );
}
