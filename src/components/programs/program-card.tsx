import { useEffect, useState } from "react";
import type { ProgramSummary, RunSummary } from "../../../shared/swarm.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { changeAgainstSeed, epochLabel, fmtChange, fmtScore, runStatusText, runTone } from "../../../shared/swarm-format.js";
import { Button } from "../ui/button.js";
import { IslandBars, Sparkline } from "../ui/charts.js";
import { Icon } from "../ui/icon.js";
import { StartRunDialog } from "./start-run-dialog.js";

const TONE_CLASS = { run: "k-tone-run", ok: "k-tone-ok", warn: "k-tone-warn", bad: "k-tone-bad", idle: "k-tone-idle" } as const;

export function RunPill({ run }: { run: RunSummary | undefined }) {
  if (!run) return <span className="k-pill k-tone-idle">Not run yet</span>;
  return (
    <span className={cn("k-pill", TONE_CLASS[runTone(run)])}>
      {run.status === "running" && <span className="size-1.5 animate-pulse rounded-full bg-current" />}
      {runStatusText(run)}
    </span>
  );
}

export function ProgramCard({ program, latest }: { program: ProgramSummary; latest: RunSummary | undefined }) {
  const openView = useApp((s) => s.openView);
  const [starting, setStarting] = useState(false);
  const change = changeAgainstSeed(program.direction, program.history);
  const open = () => openView({ kind: "program", programId: program.id });
  return (
    <article data-program-card={program.id} className="k-plate group relative flex min-w-0 flex-col gap-3 rounded-plate p-4">
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="k-heading truncate text-foreground">
            <button type="button" onClick={open} className="outline-none after:absolute after:inset-0 after:content-[''] focus-visible:underline">
              {program.name}
            </button>
          </h3>
          <p className="k-meta mt-0.5">{program.direction === "minimize" ? "Lower score is better" : "Higher score is better"}</p>
        </div>
        {program.head && (
          <span data-epoch-badge className="k-epoch" title={`Frontier epoch ${program.head.epoch}`}>
            {epochLabel(program.head.epoch)}
          </span>
        )}
      </header>
      <p className="line-clamp-2 min-h-10 text-body leading-5 text-foreground/80">{program.objective}</p>
      {program.problem ? (
        <p className="k-tone-bad rounded-keycap border px-2.5 py-1.5 text-note leading-4">Kestrel cannot read this program's saved state: {program.problem}</p>
      ) : program.head ? (
        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-baseline gap-2">
              <span data-head-score className="k-num text-[22px] font-semibold leading-none text-foreground">
                {fmtScore(program.head.score)}
              </span>
              <span className="k-meta">{program.unit ? `${program.unit}, head score` : "head score"}</span>
            </div>
            <div className="mt-1.5 flex items-center gap-1.5">
              {change ? (
                <span data-change className={cn("k-num text-note font-medium", change.better ? "text-verifier-ink" : "text-fault-ink")}>
                  {fmtChange(change)}
                  <span className="ml-1 font-sans font-normal text-muted-foreground">against the seed</span>
                </span>
              ) : (
                <span className="k-meta">Still at the seed</span>
              )}
            </div>
          </div>
          <div className="flex flex-col items-end gap-1.5">
            <Sparkline points={program.history} direction={program.direction} />
            <IslandBars bests={program.islandBests} direction={program.direction} />
          </div>
        </div>
      ) : (
        <p className="k-meta">No verified score yet. The first run verifies the seed and sets the frontier.</p>
      )}
      <footer className="relative z-10 mt-auto flex items-center justify-between gap-2 border-t border-(--hairline) pt-3">
        <div className="flex min-w-0 items-center gap-2">
          <RunPill run={latest} />
          <span className="k-meta k-num truncate">{program.runCount} {program.runCount === 1 ? "run" : "runs"}</span>
        </div>
        <Button size="sm" variant="soft" disabled={Boolean(program.activeRunId) || Boolean(program.problem)} onClick={() => setStarting(true)} aria-label={`Start a run on ${program.name}`}>
          <Icon name="play" />
          Start run
        </Button>
      </footer>
      {starting && <StartRunLoader programId={program.id} open={starting} onOpenChange={setStarting} />}
    </article>
  );
}

function StartRunLoader({ programId, open, onOpenChange }: { programId: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const detail = useSwarm((s) => s.details[programId]);
  const refresh = useSwarm((s) => s.refreshProgram);
  useEffect(() => {
    void refresh(programId);
  }, [programId, refresh]);
  return <StartRunDialog programId={programId} spec={detail?.spec ?? null} open={open && Boolean(detail)} onOpenChange={onOpenChange} />;
}
