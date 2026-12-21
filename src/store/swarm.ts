import { create } from "zustand";
import type { CascadeView, ProgramDetail, ProgramSummary, RunSummary } from "../../shared/swarm.js";
import { swarmApi } from "../lib/swarm-api.js";

type Part = "programs" | "runs" | "cascade";

interface SwarmState {
  programs: ProgramSummary[] | null;
  details: Record<string, ProgramDetail>;
  runs: RunSummary[] | null;
  cascade: CascadeView | null;
  errors: Partial<Record<Part, string>>;
  creating: boolean;
  setCreating(open: boolean): void;
  gatesRunId: string | null;
  setGatesRun(runId: string | null): void;
  refreshPrograms(): Promise<void>;
  refreshProgram(id: string): Promise<ProgramDetail | null>;
  refreshRuns(): Promise<void>;
  refreshCascade(): Promise<void>;
  refreshAll(): Promise<void>;
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const useSwarm = create<SwarmState>((set, get) => {
  const fail = (part: Part, err: unknown) => set({ errors: { ...get().errors, [part]: reason(err) } });
  const ok = (part: Part) => {
    const { [part]: _gone, ...rest } = get().errors;
    return rest;
  };
  return {
    programs: null,
    details: {},
    runs: null,
    cascade: null,
    errors: {},
    creating: false,
    setCreating: (creating) => set({ creating }),
    gatesRunId: null,
    setGatesRun: (gatesRunId) => set({ gatesRunId }),
    async refreshPrograms() {
      try {
        set({ programs: (await swarmApi.programs()).programs, errors: ok("programs") });
      } catch (err) {
        fail("programs", err);
      }
    },
    async refreshProgram(id) {
      try {
        const { program } = await swarmApi.program(id);
        set({ details: { ...get().details, [id]: program }, errors: ok("programs") });
        return program;
      } catch (err) {
        fail("programs", err);
        return null;
      }
    },
    async refreshRuns() {
      try {
        set({ runs: (await swarmApi.runs()).runs, errors: ok("runs") });
      } catch (err) {
        fail("runs", err);
      }
    },
    async refreshCascade() {
      try {
        set({ cascade: await swarmApi.cascade(), errors: ok("cascade") });
      } catch (err) {
        fail("cascade", err);
      }
    },
    async refreshAll() {
      await Promise.all([get().refreshPrograms(), get().refreshRuns(), get().refreshCascade()]);
    },
  };
});
