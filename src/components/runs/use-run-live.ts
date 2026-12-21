import { useEffect, useRef, useState } from "react";
import type { RunDetail, SwarmEvent } from "../../../shared/swarm.js";
import { swarmApi } from "../../lib/swarm-api.js";
import { useSwarm } from "../../store/swarm.js";

/**
 * A run followed live: its record, re-read shortly after each event, and every event from the first one. The stream is closed once
 * the run stops, because the server ends it and the browser would otherwise keep reconnecting.
 */
export function useRunLive(runId: string): { run: RunDetail | null; events: SwarmEvent[]; error: string | null } {
  const [run, setRun] = useState<RunDetail | null>(null);
  const [events, setEvents] = useState<SwarmEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const lastSeq = useRef(0);

  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    lastSeq.current = 0;
    setRun(null);
    setEvents([]);
    setError(null);
    const load = async () => {
      timer = undefined;
      try {
        const { run: next } = await swarmApi.run(runId);
        if (!alive) return;
        setRun(next);
        setError(null);
        void useSwarm.getState().refreshProgram(next.programId);
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      }
    };
    const soon = () => {
      if (timer === undefined) timer = window.setTimeout(() => void load(), 250);
    };
    void load();
    const close = swarmApi.subscribeRun(runId, (e) => {
      if (e.seq <= lastSeq.current) return;
      lastSeq.current = e.seq;
      setEvents((prev) => [...prev, e]);
      soon();
      if (e.type === "run-stopped") close();
    });
    return () => {
      alive = false;
      window.clearTimeout(timer);
      close();
    };
  }, [runId]);

  return { run, events, error };
}
