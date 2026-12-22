import { lazy, Suspense, useMemo, useState } from "react";
import { toast } from "sonner";
import type { SwarmEvent, Trajectory } from "../../../shared/swarm.js";
import { swarmApi } from "../../lib/swarm-api.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { RunPill } from "../programs/program-card.js";
import { epochLabel, fmtDuration, fmtScore, fmtUsd } from "../../../shared/swarm-format.js";
import { rungsPassed } from "../swarm/run-graph-model.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { Meter } from "../ui/meter.js";
import { Loading, Notice, Page, PageHeading, Panel, Stat, StatStrip } from "../ui/page.js";
import { describe, type EventTone, STRATEGY, workerLabel } from "../../../shared/swarm-words.js";
import { RunEvidence } from "./run-evidence.js";
import { useRunLive } from "./use-run-live.js";

const RunGraphStage = lazy(() => import("../swarm/run-graph-stage.js"));

const TONE_DOT: Record<EventTone, string> = {
  info: "bg-foreground/30",
  run: "bg-data",
  ok: "bg-verifier",
  warn: "bg-frontier/70",
  bad: "bg-fault",
  frontier: "bg-frontier",
  quiet: "bg-foreground/15",
};

const LOG_SHOWN = 160;

function EventLog({ events, startedAt }: { events: SwarmEvent[]; startedAt: number }) {
  const [spend, setSpend] = useState(false);
  const shown = useMemo(() => (spend ? events : events.filter((e) => e.type !== "spend")), [events, spend]);
  const rows = shown.slice(-LOG_SHOWN).reverse();
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-(--hairline) px-3 py-2">
        <h3 className="k-kicker">Event log</h3>
        <label className="flex cursor-pointer items-center gap-1.5 text-note text-muted-foreground">
          <input type="checkbox" checked={spend} onChange={(e) => setSpend(e.target.checked)} className="size-3.5 accent-[var(--accent-amber)]" />
          Show model spend
        </label>
      </div>
      <ol data-event-log className="min-h-0 flex-1 overflow-y-auto px-3 py-1">
        {rows.length === 0 && <li className="k-meta py-6 text-center">Nothing has happened yet. Events show up here the moment a worker moves.</li>}
        {rows.map((e) => {
          const { text, tone } = describe(e);
          return (
            <li key={e.seq} data-event-type={e.type} className="grid grid-cols-[3.2rem_0.75rem_1fr] items-baseline gap-x-2 py-1">
              <span className="k-num text-micro text-muted-foreground">{fmtDuration(e.at - startedAt)}</span>
              <span className={cn("size-1.5 translate-y-[-1px] self-center rounded-full", TONE_DOT[tone])} />
              <span className={cn("min-w-0 text-note leading-[18px] [overflow-wrap:anywhere]", tone === "quiet" ? "text-muted-foreground" : tone === "frontier" ? "font-medium text-frontier-ink" : "text-foreground/90")}>{text}</span>
            </li>
          );
        })}
      </ol>
      {shown.length > LOG_SHOWN && <p className="k-meta border-t border-(--hairline) px-3 py-1.5">Showing the latest {LOG_SHOWN} of {shown.length} events.</p>}
    </div>
  );
}

function TrajectoryPanel({ trajectory, onClose }: { trajectory: Trajectory; onClose: () => void }) {
  const results = "results" in trajectory ? trajectory.results : [];
  const paths = "changedPaths" in trajectory ? trajectory.changedPaths : [];
  return (
    <Panel
      title={`Worker ${workerLabel(trajectory.id)}`}
      right={
        <Button size="sm" variant="ghost" onClick={onClose} aria-label="Close worker details">
          <Icon name="x" />
        </Button>
      }
    >
      <div data-trajectory-panel={trajectory.id} className="grid gap-4 @min-[48rem]:grid-cols-2">
        <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1.5 text-body">
          <dt className="k-label">State</dt>
          <dd>{trajectory.status}</dd>
          <dt className="k-label">Wave and island</dt>
          <dd className="k-num">wave {trajectory.wave}, island {trajectory.island + 1}, try {trajectory.attempt}</dd>
          {trajectory.brief && (
            <>
              <dt className="k-label">Asked to</dt>
              <dd data-brief={trajectory.brief.strategy}>
                {STRATEGY[trajectory.brief.strategy]}
                {trajectory.brief.goal !== undefined && <span className="k-num">, aiming for {fmtScore(trajectory.brief.goal)}</span>}
                {trajectory.brief.angle && <span className="block text-muted-foreground">{trajectory.brief.angle}</span>}
              </dd>
            </>
          )}
          {trajectory.brief?.model && (
            <>
              <dt className="k-label">Model</dt>
              <dd className="k-num min-w-0 break-words" data-worker-model>{trajectory.brief.model.provider} · {trajectory.brief.model.model}</dd>
            </>
          )}
          <dt className="k-label">Rungs passed</dt>
          <dd className="k-num">{rungsPassed(trajectory)} of 3</dd>
          {paths.length > 0 && (
            <>
              <dt className="k-label">Changed files</dt>
              <dd className="k-num min-w-0 break-words">{paths.join(", ")}</dd>
            </>
          )}
          {trajectory.status === "promoted" && (
            <>
              <dt className="k-label">Result</dt>
              <dd className="k-num">{epochLabel(trajectory.epoch)}, score {fmtScore(trajectory.score)}</dd>
            </>
          )}
        </dl>
        <div>
          <span className="k-kicker mb-1.5 block">Rung results</span>
          {results.length === 0 ? (
            <p className="k-meta">No rung has judged this worker yet.</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {results.map((r) => (
                <li key={r.rung} className="flex items-baseline gap-2 text-body">
                  <span className="k-rung-glyph" aria-hidden>
                    {[0, 1, 2].map((i) => (
                      <span key={i} {...(i <= r.rung && r.pass ? { "data-pass": "" } : {})} />
                    ))}
                  </span>
                  <span className="font-medium">Rung {r.rung}</span>
                  <span className={r.pass ? "text-verifier-ink" : "text-fault-ink"}>{r.pass ? "passed" : "failed"}</span>
                  {r.score !== undefined && <span className="k-num text-muted-foreground">score {fmtScore(r.score)}</span>}
                  <span className="k-num ml-auto text-muted-foreground">{r.ms} ms</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Panel>
  );
}

export function SwarmRunPage({ runId }: { runId: string }) {
  const { run, events, error } = useRunLive(runId);
  const detail = useSwarm((s) => (run ? s.details[run.programId] : undefined));
  const name = useSwarm((s) => s.programs?.find((p) => p.id === run?.programId)?.name ?? detail?.name);
  const program = useSwarm((s) => s.programs?.find((p) => p.id === run?.programId));
  const capUsd = useSwarm((s) => s.cascade?.spend.runs.find((r) => r.runId === runId)?.capUsd ?? s.cascade?.config.perRunCapUsd ?? 0);
  const openView = useApp((s) => s.openView);
  const [stopping, setStopping] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const trajectory = useMemo(() => run?.waves.flatMap((w) => w.trajectories).find((t) => t.id === selected) ?? null, [run, selected]);

  async function stop() {
    setStopping(true);
    try {
      await swarmApi.stopRun(runId);
      await useSwarm.getState().refreshAll();
    } catch (err) {
      toast.error("The run did not stop", { description: err instanceof Error ? err.message : String(err) });
    } finally {
      setStopping(false);
    }
  }

  if (!run) {
    return <Page>{error ? <Notice>Kestrel could not open run {runId}: {error}. It may have been removed, or the server is not running.</Notice> : <Loading>Opening the run…</Loading>}</Page>;
  }
  const running = run.status === "running";
  const wave = Math.min(run.wavesRun + (running ? 1 : 0), run.wavesPlanned);
  return (
    <Page>
      <PageHeading
        kicker={
          <button type="button" className="outline-none hover:underline focus-visible:underline" onClick={() => openView({ kind: "program", programId: run.programId })}>
            {name ?? run.programId}
          </button>
        }
        title={
          <span className="flex items-center gap-3">
            <span className="k-num">{run.id}</span>
            <RunPill run={run} />
            <span data-epoch-badge className="k-epoch text-[12px]">{epochLabel(run.epoch)}</span>
          </span>
        }
        sub={run.stopDetail ?? undefined}
        right={
          <>
            <Button size="sm" variant="soft" onClick={() => openView({ kind: "gates" })}>
              <Icon name="shield-check" />
              Gates
            </Button>
            {running && (
              <Button size="sm" variant="destructive" disabled={stopping} onClick={() => void stop()}>
                <Icon name="pause" />
                {stopping ? "Stopping…" : "Stop run"}
              </Button>
            )}
          </>
        }
      />
      {error && <Notice tone="warn">The live view lost touch with the server: {error}. It will pick up again when Kestrel answers.</Notice>}
      <StatStrip>
        <Stat label="Progress" value={`${wave} of ${run.wavesPlanned}`} unit="waves" caption={running ? `${run.settings.waveSize} workers a wave, ${run.settings.concurrency} at a time` : `${run.wavesRun} ran`} />
        <Stat label="Frontier epoch" value={epochLabel(run.epoch)} caption={`started at ${epochLabel(run.startEpoch)}, ${run.promotions} ${run.promotions === 1 ? "promotion" : "promotions"}`} tone={run.promotions > 0 ? "ok" : undefined} />
        <Stat label="Best score" value={fmtScore(run.bestScore)} unit={program?.unit ?? undefined} caption={`at the start of this run ${fmtScore(run.startScore)}`} />
        <div className="flex min-w-0 flex-col gap-1.5 px-4 py-3">
          <span className="k-label">Spend against cap</span>
          <span className="k-num text-[20px] font-semibold leading-none">{fmtUsd(run.spendUsd)}</span>
          <Meter value={run.spendUsd} cap={capUsd} label="Spend against the run's cap" />
          <span className="k-meta k-num h-4 leading-4">of {fmtUsd(capUsd)}</span>
        </div>
      </StatStrip>
      <div className="grid gap-4 @min-[64rem]:grid-cols-[1fr_22rem]">
        <section className="k-hairline h-[520px] min-w-0 overflow-hidden rounded-overlay" aria-label="Swarm graph">
          <Suspense fallback={<Loading>Starting the graph…</Loading>}>
            <RunGraphStage runId={run.id} run={run} frontier={detail?.frontier ?? null} onSelect={setSelected} />
          </Suspense>
        </section>
        <section className="k-hairline h-[520px] min-w-0 overflow-hidden rounded-overlay" aria-label="Event log">
          <EventLog events={events} startedAt={run.startedAt} />
        </section>
      </div>
      {trajectory && <TrajectoryPanel trajectory={trajectory} onClose={() => setSelected(null)} />}
      {program && <RunEvidence run={run} direction={program.direction} unit={program.unit} />}
    </Page>
  );
}
