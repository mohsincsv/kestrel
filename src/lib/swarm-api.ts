import type { ArtifactRef, CascadeConfig, CascadeView, ProgramDetail, ProgramSummary, RunDetail, RunReport, RunSettings, RunSummary, SwarmEvent, SwarmSettings } from "../../shared/swarm.js";
import { req } from "./api.js";

export interface ArtifactView {
  artifact: ArtifactRef;
  files: Array<{ path: string; bytes: number; text?: string; truncated?: boolean; binary?: boolean }>;
}

const enc = encodeURIComponent;

export const swarmApi = {
  programs: () => req<{ programs: ProgramSummary[] }>("/api/swarm/programs"),
  program: (id: string) => req<{ program: ProgramDetail }>(`/api/swarm/programs/${enc(id)}`),
  examples: () => req<{ examples: Array<{ id: string; name: string; objective: string; path: string }> }>("/api/swarm/examples"),
  createProgram: (path: string) => req<{ program: ProgramDetail }>("/api/swarm/programs", { method: "POST", body: JSON.stringify({ path }) }),
  artifact: (programId: string, artifactId: string) => req<ArtifactView>(`/api/swarm/programs/${enc(programId)}/artifacts/${enc(artifactId)}`),
  startRun: (programId: string, settings: Partial<RunSettings>, workspaceId?: string) =>
    req<{ run: RunSummary }>(`/api/swarm/programs/${enc(programId)}/runs`, { method: "POST", body: JSON.stringify({ settings, ...(workspaceId ? { workspaceId } : {}) }) }),
  runs: (programId?: string) => req<{ runs: RunSummary[] }>(`/api/swarm/runs${programId ? `?programId=${enc(programId)}` : ""}`),
  run: (id: string) => req<{ run: RunDetail }>(`/api/swarm/runs/${enc(id)}`),
  report: (id: string) => req<{ report: RunReport }>(`/api/swarm/runs/${enc(id)}/report`),
  stopRun: (id: string) => req<{ run: RunSummary }>(`/api/swarm/runs/${enc(id)}/stop`, { method: "POST" }),
  cascade: () => req<CascadeView>("/api/swarm/cascade"),
  setCascade: (config: CascadeConfig) => req<CascadeView>("/api/swarm/cascade", { method: "PUT", body: JSON.stringify({ config }) }),
  setSettings: (settings: SwarmSettings) => req<{ settings: SwarmSettings }>("/api/swarm/settings", { method: "PUT", body: JSON.stringify({ settings }) }),
  /** The run's events from the start, then live. Close it once `run-stopped` arrives: the server ends the stream and the browser would reconnect. */
  subscribeRun(id: string, onEvent: (e: SwarmEvent) => void): () => void {
    const es = new EventSource(`/api/swarm/runs/${enc(id)}/events`);
    es.onmessage = (m) => {
      try {
        onEvent(JSON.parse(m.data) as SwarmEvent);
      } catch {
      }
    };
    return () => es.close();
  },
};
