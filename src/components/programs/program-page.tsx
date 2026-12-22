import { useMemo, useState } from "react";
import type { Elite, ProgramDetail } from "../../../shared/swarm.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { usePoll } from "../channels/people.js";
import { ArtifactBrowser } from "../notebooks/artifact-browser.js";
import { RunTable } from "../runs/run-table.js";
import { changeAgainstSeed, epochLabel, fmtChange, fmtMetrics, fmtScore, fmtScoreUnit } from "../../../shared/swarm-format.js";
import { Button } from "../ui/button.js";
import { ScoreChart } from "../ui/charts.js";
import { Icon } from "../ui/icon.js";
import { EmptyState, Loading, Notice, Page, PageHeading, Panel, SectionHead, Stat, StatStrip } from "../ui/page.js";
import { StartRunDialog } from "./start-run-dialog.js";

const Spec = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="grid grid-cols-[8.5rem_1fr] gap-3 py-1.5 text-body">
    <dt className="k-label">{label}</dt>
    <dd className="min-w-0 text-foreground/90">{children}</dd>
  </div>
);

function IslandsPanel({ program }: { program: ProgramDetail }) {
  const f = program.frontier;
  if (!f) return null;
  const all = f.islands.flatMap((i) => i.elites.map((e) => e.score));
  const lo = Math.min(...all, f.head.score);
  const hi = Math.max(...all, f.head.score);
  const x = (score: number) => (hi === lo ? 50 : ((score - lo) / (hi - lo)) * 100);
  // The axis runs worse to better, so the head always sits at the right edge.
  const pos = (score: number) => (program.direction === "minimize" ? 100 - x(score) : x(score));
  const niches = f.islands.flatMap((i) => i.niches.map((n) => ({ island: i.index, ...n })));
  return (
    <Panel title="Islands and elites" right={<span className="k-meta">Better is to the right. The head is ringed in amber.</span>}>
      <div className="flex flex-col gap-3">
        {f.islands.map((island) => (
          <div key={island.index} data-island={island.index} className="grid grid-cols-[4.5rem_1fr_auto] items-center gap-3">
            <span className="k-label">Island {island.index + 1}</span>
            <div className="k-recess-soft relative h-6 rounded-full">
              {island.elites.map((e: Elite) => {
                const isHead = e.artifact.id === f.head.artifact.id;
                return (
                  <span
                    key={e.artifact.id}
                    title={`${epochLabel(e.epoch)}: score ${fmtScore(e.score)}`}
                    className={cn("absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full", isHead ? "bg-frontier ring-2 ring-frontier/40" : "bg-data")}
                    style={{ left: `${Math.min(97, Math.max(3, pos(e.score)))}%` }}
                  />
                );
              })}
            </div>
            <span className="k-meta k-num w-24 text-right">
              {island.elites.length} {island.elites.length === 1 ? "elite" : "elites"}
            </span>
          </div>
        ))}
      </div>
      {niches.length > 0 && (
        <div className="mt-4">
          <span className="k-kicker mb-1.5 block">Niches</span>
          <div className="k-hairline divide-y divide-(--hairline) overflow-hidden rounded-plate">
            {niches.map((n) => (
              <div key={`${n.island}:${n.key}`} className="grid grid-cols-[4.5rem_1fr_auto_auto] items-center gap-3 px-3 py-1.5 text-note">
                <span className="k-label">Island {n.island + 1}</span>
                <span className="k-num truncate">{n.key}</span>
                <span className="k-num">{fmtScore(n.elite.score)}</span>
                <span className="k-epoch">{epochLabel(n.elite.epoch)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </Panel>
  );
}

function SpecPanel({ program }: { program: ProgramDetail }) {
  const { spec } = program;
  const cascade = useSwarm((s) => s.cascade);
  return (
    <Panel title="Program spec">
      <dl className="divide-y divide-(--hairline)">
        <Spec label="Objective">
          <p className="whitespace-pre-wrap leading-6">{spec.objective}</p>
        </Spec>
        <Spec label="Direction">{spec.direction === "minimize" ? "Lower score is better" : "Higher score is better"}{spec.target !== undefined && <span className="k-num">, target {fmtScoreUnit(spec.target, program.unit)}</span>}</Spec>
        <Spec label="Rungs">
          <ol className="flex flex-col gap-1">
            {spec.rungs.map((r, i) => (
              <li key={i} className="flex min-w-0 items-baseline gap-2">
                <span className="k-label shrink-0">{["Smoke", "Tests", "Benchmark"][i]}</span>
                <code className="k-num truncate text-note text-muted-foreground" title={r.command.join(" ")}>{r.command.join(" ")}</code>
                <span className="k-meta k-num ml-auto shrink-0">{Math.round(r.timeoutMs / 1000)} s limit</span>
              </li>
            ))}
          </ol>
        </Spec>
        <Spec label="Protected paths">{spec.protectedPaths.length ? <span className="k-num">{spec.protectedPaths.join(", ")}</span> : <span className="k-meta">None. Workers may change any file.</span>}</Spec>
        <Spec label="Worker">{spec.worker === "agent" ? "An agent session per trajectory, editing through a confined tool" : "One completion per trajectory, returning file edits"}</Spec>
        <Spec label="Search">
          Each wave is spread over {spec.strategies.length === 1 ? "one strategy" : `${spec.strategies.length} strategies`}: {spec.strategies.join(", ")}
          {spec.angles.length > 0 && <span className="block text-muted-foreground">Angles: {spec.angles.join("; ")}</span>}
        </Spec>
        <Spec label="Islands">
          <span className="k-num">{spec.islands} islands, {spec.slotsPerIsland} elites each</span>
        </Spec>
        <Spec label="Smallest gain"><span className="k-num">{(spec.minImprovement * 100).toFixed(spec.minImprovement * 100 % 1 ? 1 : 0)} %</span> over the head to count as a promotion</Spec>
        <Spec label="Audit">{spec.audit ? <span className="k-num">On, change sets up to {Math.round(spec.audit.maxBytes / 1024)} KB</span> : "Off"}</Spec>
        <Spec label="Run defaults">
          <span className="k-num">
            {spec.run.waves ?? 6} waves of {spec.run.waveSize ?? 4}, {spec.run.concurrency ?? 2} at a time
          </span>
        </Spec>
        <Spec label="Budget">
          {cascade ? <span className="k-num">Up to ${cascade.config.perRunCapUsd} a run and ${cascade.config.dailyCapUsd} a day, set in Models and budget</span> : <span className="k-meta">Reading the caps…</span>}
        </Spec>
      </dl>
    </Panel>
  );
}

export function ProgramPage({ programId }: { programId: string }) {
  const program = useSwarm((s) => s.details[programId]);
  const refresh = useSwarm((s) => s.refreshProgram);
  const refreshCascade = useSwarm((s) => s.refreshCascade);
  const error = useSwarm((s) => s.errors.programs);
  const programs = useSwarm((s) => s.programs);
  const names = useMemo(() => new Map(programs?.map((p) => [p.id, p.name])), [programs]);
  const openView = useApp((s) => s.openView);
  const [starting, setStarting] = useState(false);
  usePoll(async () => {
    await Promise.all([refresh(programId), refreshCascade()]);
  }, 3000);

  if (!program) {
    return <Page>{error ? <Notice action={<Button size="sm" variant="soft" onClick={() => void refresh(programId)}>Retry</Button>}>Kestrel could not open this program: {error}. It may have been removed, or the server is not running.</Notice> : <Loading>Opening the program…</Loading>}</Page>;
  }
  const change = changeAgainstSeed(program.direction, program.history);
  const head = program.frontier?.head;
  return (
    <Page>
      <PageHeading
        kicker="Program"
        title={
          <span className="flex items-center gap-3">
            <span className="truncate">{program.name}</span>
            {head && <span data-epoch-badge className="k-epoch text-[12px]">{epochLabel(head.epoch)}</span>}
          </span>
        }
        sub={program.objective}
        right={
          <>
            <Button size="sm" variant="soft" onClick={() => openView({ kind: "gates" })}>
              <Icon name="shield-check" />
              Gates
            </Button>
            {program.activeRunId ? (
              <Button size="sm" onClick={() => openView({ kind: "swarm-run", runId: program.activeRunId as string })}>
                <Icon name="orbit" />
                Watch the run
              </Button>
            ) : (
              <Button size="sm" disabled={Boolean(program.problem)} onClick={() => setStarting(true)}>
                <Icon name="play" />
                Start run
              </Button>
            )}
          </>
        }
      />
      {program.problem && <Notice>Kestrel cannot read this program's saved state: {program.problem}. Fix or remove that file before starting a run.</Notice>}
      <StatStrip>
        <Stat label="Head score" value={head ? fmtScore(head.score) : "none"} unit={head ? (program.unit ?? undefined) : undefined} caption={head ? fmtMetrics(head.metrics) : "No verified score yet"} />
        <Stat label="Against the seed" value={change ? fmtChange(change) : "none"} tone={change ? (change.better ? "ok" : "bad") : undefined} caption={change ? "Head compared with the seed" : "Still at the seed"} />
        <Stat label="Frontier epoch" value={head ? epochLabel(head.epoch) : "none"} caption={program.frontier ? `Written ${program.frontier.epoch} times` : "Set by the first run"} />
        <Stat label="Runs" value={program.runCount} caption={program.activeRunId ? `${program.activeRunId} is going` : "None going"} />
      </StatStrip>
      <SectionHead label="Frontier" hint="The head's score at each epoch it held it." />
      {program.history.length === 0 ? (
        <section className="k-hairline rounded-overlay">
          <EmptyState icon="trending-up" title="No frontier yet" action={<Button size="sm" onClick={() => setStarting(true)}>Start the first run</Button>}>
            The first run verifies the seed through all three rungs. That score becomes the starting point the swarm tries to beat.
          </EmptyState>
        </section>
      ) : (
        <Panel>
          <ScoreChart points={program.history} direction={program.direction} unit={program.unit} />
        </Panel>
      )}
      <IslandsPanel program={program} />
      <SectionHead label="Artifacts" hint="Read-only copies of the head, each elite and the seed." />
      <Panel>
        <ArtifactBrowser programId={program.id} seed={program.seed} frontier={program.frontier} />
      </Panel>
      <SpecPanel program={program} />
      <SectionHead label="Recent runs" count={program.runs.length} />
      {program.runs.length === 0 ? <p className="k-meta">No runs yet.</p> : <RunTable runs={program.runs.slice(0, 8)} names={names} showProgram={false} />}
      <StartRunDialog programId={program.id} spec={program.spec} open={starting} onOpenChange={setStarting} />
    </Page>
  );
}
