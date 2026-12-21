import { useEffect, useMemo, useRef } from "react";
import { type SwarmCue, playSwarmCue } from "../../lib/swarm-sound.js";
import { Badge, Dot } from "../ui/button.js";
import { GraphCanvas } from "./graph-canvas.js";
import { buildSwarmGraph, type SwarmGraphInput, type SwarmGraphNode, type SwarmGraphStatus } from "./swarm-graph-model.js";

// The chat's swarm graph: one chat's lead in the middle and the crew around it, on the shared stage.
// Loaded on demand, so three.js stays out of the main bundle until the owner first opens the stage.

export interface SwarmGraphStageProps extends SwarmGraphInput {
  onOpen: (sessionId: string) => void;
}

/** Plays a cue when a run joins the stage, finishes or fails. Nodes already on the stage when it opens stay quiet. */
function useCrewCues(nodes: SwarmGraphNode[]): void {
  const seen = useRef<Map<string, SwarmGraphStatus> | null>(null);
  useEffect(() => {
    const crew = nodes.filter((n) => n.kind === "specialist" || n.kind === "task");
    const before = seen.current;
    seen.current = new Map(crew.map((n) => [n.key, n.status]));
    if (!before) return;
    let cue: SwarmCue | null = null;
    for (const n of crew) {
      const was = before.get(n.key);
      if (n.status === "failed" && was !== "failed") cue = "fault";
      else if (n.status === "done" && was !== undefined && was !== "done" && cue !== "fault") cue = "complete";
      else if (was === undefined && (n.status === "running" || n.status === "paused") && !cue) cue = "deploy";
    }
    if (cue) playSwarmCue(cue);
  }, [nodes]);
}

export default function SwarmGraphStage(props: SwarmGraphStageProps) {
  const { onOpen, chatId, lead, runs, files, nameOf } = props;
  const graph = useMemo(() => buildSwarmGraph({ chatId, lead, runs, files, nameOf }), [chatId, lead, runs, files, nameOf]);
  useCrewCues(graph.nodes);
  const empty = !graph.nodes.some((n) => n.kind === "specialist" || n.kind === "task");

  return (
    <GraphCanvas graph={graph} graphId={chatId} onOpen={(node) => node.sessionId && onOpen(node.sessionId)}>
      <div className="pointer-events-none absolute left-3 top-3">
        <div className="k-wash rounded-overlay px-3.5 py-2.5">
          <div className="flex items-center gap-2">
            <span className="k-heading-sm text-foreground">Swarm graph</span>
            <Badge tone={graph.counts.running > 0 ? "active" : "neutral"}>
              <Dot tone={graph.counts.running > 0 ? "active" : "idle"} live={graph.counts.running > 0} />
              {graph.counts.running > 0 ? "Live" : "Idle"}
            </Badge>
          </div>
          <div data-swarm-counts className="mt-0.5 flex items-center gap-3 text-micro k-num">
            <span className="text-verifier-ink">{graph.counts.running} running</span>
            <span className="text-foreground/40">{graph.counts.done} complete</span>
            {graph.counts.failed > 0 && <span className="text-fault-ink">{graph.counts.failed} failed</span>}
          </div>
        </div>
      </div>
      <div className="k-wash pointer-events-none absolute right-3 top-3 hidden h-[26px] items-center rounded-full px-3 text-micro text-muted-foreground @min-[40rem]:flex">
        Drag to orbit · Scroll to zoom · Click an agent for its transcript
      </div>
      {empty && (
        <div className="pointer-events-none absolute inset-x-0 top-20 flex justify-center">
          <div className="k-wash flex animate-rise-in flex-col items-center gap-1 rounded-overlay px-8 py-6 text-center">
            <span className="k-heading text-foreground">No agents deployed yet</span>
            <span className="max-w-[360px] text-body leading-6 text-muted-foreground">Specialists and tasks appear here as {lead.name} sends them out.</span>
          </div>
        </div>
      )}
    </GraphCanvas>
  );
}
