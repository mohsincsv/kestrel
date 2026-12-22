import type { RunSummary } from "../../../shared/swarm.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { RunPill } from "../programs/program-card.js";
import { epochLabel, fmtUsd } from "../../../shared/swarm-format.js";
import { Meter } from "../ui/meter.js";

export function RunTable({ runs, names, showProgram = true }: { runs: RunSummary[]; names?: Map<string, string>; showProgram?: boolean }) {
  const openView = useApp((s) => s.openView);
  const spend = useSwarm((s) => s.cascade?.spend.runs);
  const perRunCap = useSwarm((s) => s.cascade?.config.perRunCapUsd ?? 0);
  const cols = showProgram ? "grid-cols-[minmax(7rem,1.1fr)_minmax(8rem,1.3fr)_minmax(7rem,1fr)_5.5rem_4rem_minmax(8rem,1.4fr)]" : "grid-cols-[minmax(7rem,1.1fr)_minmax(7rem,1fr)_5.5rem_4rem_minmax(8rem,1.4fr)]";
  return (
    <div className="k-hairline overflow-hidden rounded-overlay" role="table" aria-label="Swarm runs">
      <div role="row" className={cn("k-kicker grid items-center gap-3 border-b border-(--hairline) px-4 py-2", cols)}>
        <span role="columnheader">Run</span>
        {showProgram && <span role="columnheader">Program</span>}
        <span role="columnheader">Status</span>
        <span role="columnheader">Progress</span>
        <span role="columnheader">Epoch</span>
        <span role="columnheader">Spend against cap</span>
      </div>
      <div className="divide-y divide-(--hairline)">
        {runs.map((run) => {
          const cap = spend?.find((s) => s.runId === run.id)?.capUsd ?? perRunCap;
          return (
            <button
              key={run.id}
              type="button"
              role="row"
              data-swarm-run-row={run.id}
              onClick={() => openView({ kind: "swarm-run", runId: run.id })}
              className={cn("k-hover-row grid w-full items-center gap-3 px-4 py-2.5 text-left outline-none focus-visible:bg-foreground/[0.04]", cols)}
            >
              <span role="cell" className="k-num truncate text-body font-medium text-foreground">{run.id}</span>
              {showProgram && <span role="cell" className="truncate text-body">{names?.get(run.programId) ?? run.programId}</span>}
              <span role="cell" className="min-w-0">
                <RunPill run={run} />
              </span>
              <span role="cell" className="k-num text-note text-muted-foreground">
                wave {Math.min(run.wavesRun + (run.status === "running" ? 1 : 0), run.wavesPlanned)} of {run.wavesPlanned}
              </span>
              <span role="cell" className="k-num text-note text-foreground">
                {epochLabel(run.epoch)}
                {run.promotions > 0 && <span className="ml-1 text-verifier-ink">+{run.promotions}</span>}
              </span>
              <span role="cell" className="min-w-0">
                <span className="k-num flex justify-between text-note text-muted-foreground">
                  <span>{fmtUsd(run.spendUsd)}</span>
                  <span>of {fmtUsd(cap)}</span>
                </span>
                <Meter value={run.spendUsd} cap={cap} label={`Spend of run ${run.id}`} className="mt-1" />
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
