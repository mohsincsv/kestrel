import { useMemo } from "react";
import type { Elite, FrontierState, QueueItem, RunDetail, SwarmEvent, TabuEntry, Trajectory } from "../../../shared/swarm.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { usePoll } from "../channels/people.js";
import { describe, workerLabel } from "../../../shared/swarm-words.js";
import { useRunLive } from "../runs/use-run-live.js";
import { epochLabel, fmtScore } from "../../../shared/swarm-format.js";
import { Button } from "../ui/button.js";
import { INPUT } from "../ui/field.js";
import { EmptyState, Loading, Notice, Page, PageHeading, SectionHead, Stat, StatStrip } from "../ui/page.js";

const RUNG_NAMES = ["Smoke", "Tests and invariants", "Full benchmark"] as const;

interface RungCounts {
  entered: number;
  passed: number;
  pruned: number;
  failed: number;
}

const results = (t: Trajectory) => ("results" in t ? t.results : []);

export function rungCounts(run: RunDetail): RungCounts[] {
  const out: RungCounts[] = [0, 1, 2].map(() => ({ entered: 0, passed: 0, pruned: 0, failed: 0 }));
  for (const wave of run.waves) {
    for (const t of wave.trajectories) {
      for (const r of results(t)) {
        out[r.rung].entered++;
        if (r.pass) out[r.rung].passed++;
        else out[r.rung].failed++;
      }
      if (t.status === "verifying") out[t.rung].entered += results(t).some((r) => r.rung === t.rung) ? 0 : 1;
      if (t.status === "pruned" && t.rung !== null && t.reason === "asha-halved") out[t.rung].pruned++;
    }
  }
  return out;
}

/** Rung checks a flat ladder would have run (every candidate on all three rungs) minus the ones that ran. */
export function evaluationsSaved(run: RunDetail): { saved: number; flat: number } {
  let flat = 0;
  let ran = 0;
  for (const wave of run.waves) {
    for (const t of wave.trajectories) {
      const rs = results(t);
      if (rs.length === 0) continue;
      flat += 3;
      ran += rs.length;
    }
  }
  return { saved: Math.max(0, flat - ran), flat };
}

function RungCard({ rung, counts, evaluations, eta, ruleText }: { rung: number; counts: RungCounts; evaluations: number; eta: number; ruleText: string }) {
  const rate = counts.entered ? Math.round((counts.passed / counts.entered) * 100) : null;
  return (
    <div data-rung-card={rung} className="k-plate flex min-w-0 flex-col gap-3 rounded-plate p-4">
      <header className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="k-rung-glyph" aria-hidden>
            {[0, 1, 2].map((i) => (
              <span key={i} {...(i <= rung ? { "data-pass": "" } : {})} />
            ))}
          </span>
          <h3 className="k-heading text-foreground">Rung {rung}</h3>
        </div>
        <span className="k-meta">{RUNG_NAMES[rung]}</span>
      </header>
      <dl className="grid grid-cols-4 gap-2">
        {(
          [
            ["Entered", counts.entered, ""],
            ["Passed", counts.passed, "text-verifier-ink"],
            ["Pruned", counts.pruned, "text-muted-foreground"],
            ["Failed", counts.failed, counts.failed ? "text-fault-ink" : "text-muted-foreground"],
          ] as const
        ).map(([label, n, tone]) => (
          <div key={label} className="min-w-0">
            <dt className="k-label">{label}</dt>
            <dd data-count={label.toLowerCase()} className={cn("k-num text-[20px] font-semibold leading-tight", tone)}>
              {n}
            </dd>
          </div>
        ))}
      </dl>
      <footer className="k-meta k-num flex flex-wrap justify-between gap-x-3 border-t border-(--hairline) pt-2.5">
        <span>{rate === null ? "Nothing has reached this rung" : `${rate} % of entries passed`}</span>
        <span>{evaluations} checks run</span>
        <span title={ruleText}>keeps the top 1 in {eta}</span>
      </footer>
    </div>
  );
}

const MERGE_REASON: Record<string, string> = {
  "merge-conflict": "Conflict",
  "post-merge-failed": "Failed after merging",
  regression: "Worse than the head",
  "no-improvement": "No real gain",
  "stale-epoch": "Head moved first",
  stopped: "Run stopped",
};

function parentEpoch(frontier: FrontierState | null, t: Trajectory | undefined): string {
  if (!t || !frontier) return "none";
  if (t.parent.id === frontier.head.artifact.id) return epochLabel(frontier.head.epoch);
  const elite = frontier.islands.flatMap((i) => i.elites).find((e: Elite) => e.artifact.id === t.parent.id);
  return elite ? epochLabel(elite.epoch) : "earlier";
}

interface QueueRow {
  item: QueueItem;
  parent: string;
  merge: string;
  reverify: string;
  outcome: string;
  tone: "ok" | "bad" | "run" | "idle";
}

function queueRows(run: RunDetail, events: SwarmEvent[], frontier: FrontierState | null): QueueRow[] {
  const all = new Map(run.waves.flatMap((w) => w.trajectories).map((t) => [t.id, t]));
  return run.queue.map((item) => {
    const mine = events.filter((e) => "trajectoryId" in e && e.trajectoryId === item.trajectoryId);
    const merged = mine.find((e) => e.type === "merged");
    const after = merged ? mine.filter((e) => e.seq > merged.seq && (e.type === "rung-passed" || e.type === "rung-failed")) : [];
    const failedRung = after.find((e) => e.type === "rung-failed");
    const merge = !merged || merged.type !== "merged" ? (item.status === "waiting" ? "Waiting" : "Not needed") : merged.clean ? "Clean" : `Conflict in ${merged.conflicts.join(", ")}`;
    const reverify = failedRung && failedRung.type === "rung-failed" ? `Failed rung ${failedRung.rung}` : after.length ? `Passed ${after.length} of 3 rungs` : item.status === "waiting" ? "Waiting" : "Measured against the head";
    const outcome = item.status === "promoted" ? `Promoted to ${epochLabel(item.epoch)}` : item.status === "rejected" ? `${MERGE_REASON[item.reason] ?? item.reason}${item.kept ? `, kept on island ${item.island + 1}` : ""}` : item.status === "processing" ? "Checking now" : "Waiting its turn";
    return { item, parent: item.kind === "synthesis" ? "head" : parentEpoch(frontier, all.get(item.trajectoryId)), merge, reverify, outcome, tone: item.status === "promoted" ? "ok" : item.status === "rejected" ? (item.kept ? "idle" : "bad") : item.status === "processing" ? "run" : "idle" };
  });
}

const TONE = { ok: "k-tone-ok", bad: "k-tone-bad", run: "k-tone-run", idle: "k-tone-idle" } as const;

function TabuTable({ entries, run }: { entries: TabuEntry[]; run: RunDetail }) {
  const now = run.wavesRun;
  return (
    <div className="k-hairline overflow-hidden rounded-overlay" role="table" aria-label="Tabu list">
      <div role="row" className="k-kicker grid grid-cols-[6rem_8rem_4rem_6rem_4rem_1fr] items-center gap-3 border-b border-(--hairline) px-4 py-2">
        <span role="columnheader">Fingerprint</span>
        <span role="columnheader">Reason</span>
        <span role="columnheader">Rung</span>
        <span role="columnheader">Waves left</span>
        <span role="columnheader">Hits</span>
        <span role="columnheader">Files</span>
      </div>
      <div className="divide-y divide-(--hairline)">
        {entries.map((t) => (
          <div key={t.fingerprint} role="row" data-tabu={t.fingerprint.slice(0, 8)} className="grid grid-cols-[6rem_8rem_4rem_6rem_4rem_1fr] items-baseline gap-3 px-4 py-2 text-body" title={t.note}>
            <code className="k-num text-note">{t.fingerprint.slice(0, 8)}</code>
            <span>{t.reason.replace(/-/g, " ")}</span>
            <span className="k-num">{t.rung === undefined ? "none" : t.rung}</span>
            <span className="k-num">{Math.max(0, t.expiresWave - now)} {t.expiresWave - now === 1 ? "wave" : "waves"}</span>
            <span className="k-num">{t.hits}</span>
            <span className="k-num min-w-0 truncate text-note text-muted-foreground">{t.paths.join(", ") || "no files"}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function Scope() {
  const runs = useSwarm((s) => s.runs) ?? [];
  const programs = useSwarm((s) => s.programs) ?? [];
  const chosen = useSwarm((s) => s.gatesRunId);
  const setRun = useSwarm((s) => s.setGatesRun);
  const name = (id: string) => programs.find((p) => p.id === id)?.name ?? id;
  return (
    <select aria-label="Run to show" value={chosen ?? runs[0]?.id ?? ""} onChange={(e) => setRun(e.target.value)} className={cn(INPUT, "h-9 w-auto min-w-72 cursor-pointer py-0 pr-8")}>
      {runs.map((r) => (
        <option key={r.id} value={r.id}>
          {name(r.programId)}, {r.id}, {r.status === "running" ? "running" : "stopped"}
        </option>
      ))}
    </select>
  );
}

function GatesFor({ runId }: { runId: string }) {
  const { run, events, error } = useRunLive(runId);
  const frontier = useSwarm((s) => (run ? s.details[run.programId]?.frontier : null)) ?? null;
  const rows = useMemo(() => (run ? queueRows(run, events, frontier) : []), [run, events, frontier]);
  const aspirations = events.filter((e): e is Extract<SwarmEvent, { type: "aspiration" }> => e.type === "aspiration");
  if (!run) return error ? <Notice>Kestrel could not read run {runId}: {error}.</Notice> : <Loading>Reading the gates…</Loading>;
  const counts = rungCounts(run);
  const { saved, flat } = evaluationsSaved(run);
  return (
    <>
      <StatStrip>
        <Stat label="Evaluations saved" value={saved} unit="checks" caption={flat ? `of ${flat} a flat ladder would run` : "Nothing has been checked yet"} tone={saved > 0 ? "ok" : undefined} />
        <Stat label="Halving factor" value={`1 in ${run.settings.eta}`} caption="Share each rung lets through" />
        <Stat label="Queue" value={run.queue.length} caption={`${run.queue.filter((q) => q.status === "promoted").length} promoted, ${run.queue.filter((q) => q.status === "rejected").length} turned back`} />
        <Stat label="Tabu entries" value={run.tabu.length} caption={`${aspirations.length} let through by the aspiration rule`} />
      </StatStrip>
      <SectionHead label="Rung ladder" hint="A candidate climbs a rung only if it passes and ranks in the top share of what that rung has seen." />
      <div className="grid gap-4 @min-[48rem]:grid-cols-3">
        {[0, 1, 2].map((r) => (
          <RungCard key={r} rung={r} counts={counts[r]} evaluations={run.evaluations[r]} eta={run.settings.eta} ruleText="Successive halving: a rung passes the top share of the candidates it has seen." />
        ))}
      </div>
      <SectionHead label="Promotion queue" count={rows.length} hint="Winners go through one at a time. Each is merged onto the head and checked again before it can be promoted." />
      {rows.length === 0 ? (
        <p className="k-meta">No winner has reached the queue in this run.</p>
      ) : (
        <div className="k-hairline overflow-hidden rounded-overlay" role="table" aria-label="Promotion queue">
          <div role="row" className="k-kicker grid grid-cols-[9rem_5rem_1fr_1fr_1fr] items-center gap-3 border-b border-(--hairline) px-4 py-2">
            <span role="columnheader">Candidate</span>
            <span role="columnheader">Parent</span>
            <span role="columnheader">Merge</span>
            <span role="columnheader">Check again</span>
            <span role="columnheader">Outcome</span>
          </div>
          <div className="divide-y divide-(--hairline)">
            {rows.map(({ item, parent, merge, reverify, outcome, tone }) => (
              <div key={item.trajectoryId} role="row" data-queue-item={item.trajectoryId} className="grid grid-cols-[9rem_5rem_1fr_1fr_1fr] items-center gap-3 px-4 py-2 text-body">
                <span className="min-w-0">
                  <span className="k-num block truncate font-medium">{item.kind === "synthesis" ? "Combined change" : `Worker ${workerLabel(item.trajectoryId)}`}</span>
                  <span className="k-meta k-num">{item.candidate.id.slice(0, 8)}, score {fmtScore(item.score)}</span>
                </span>
                <span className="k-num">{parent}</span>
                <span className="min-w-0 truncate">{merge}</span>
                <span className="min-w-0 truncate">{reverify}</span>
                <span>
                  <span className={cn("k-pill", TONE[tone])}>{outcome}</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
      <SectionHead label="Tabu list" count={run.tabu.length} hint="Changes that already failed are remembered for a few waves, so workers do not repeat them." />
      {run.tabu.length === 0 ? <p className="k-meta">Nothing is on the tabu list. A failed change lands here the moment a rung rejects it.</p> : <TabuTable entries={run.tabu} run={run} />}
      <SectionHead label="Aspiration events" count={aspirations.length} hint="A tabu change may still go on if its first score beats the best seen in the run." />
      {aspirations.length === 0 ? (
        <p className="k-meta">No tabu change has beaten the best score yet.</p>
      ) : (
        <ul className="k-hairline divide-y divide-(--hairline) overflow-hidden rounded-overlay">
          {aspirations.map((e) => (
            <li key={e.seq} className="px-4 py-2 text-body">
              {describe(e).text}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function GatesPage() {
  const runs = useSwarm((s) => s.runs);
  const error = useSwarm((s) => s.errors.runs);
  const chosen = useSwarm((s) => s.gatesRunId);
  const refreshAll = useSwarm((s) => s.refreshAll);
  const setView = useApp((s) => s.setView);
  usePoll(refreshAll, 4000);
  const runId = chosen && runs?.some((r) => r.id === chosen) ? chosen : (runs?.[0]?.id ?? null);
  return (
    <Page>
      <PageHeading title="Gates" sub="The verifier ladder that decides what counts: three rungs, a one-at-a-time promotion queue, and a memory of what already failed." right={runs?.length ? <Scope /> : undefined} />
      {error && (
        <Notice action={<Button size="sm" variant="soft" onClick={() => void refreshAll()}>Retry</Button>}>
          Kestrel could not read the runs: {error}. Check that Kestrel is still running, then retry.
        </Notice>
      )}
      {runs === null && !error ? (
        <Loading>Reading the runs…</Loading>
      ) : !runId ? (
        <section className="k-hairline rounded-overlay">
          <EmptyState icon="shield-check" title="No gates to show yet" action={<Button size="sm" onClick={() => setView({ kind: "home" })}>Open Programs</Button>}>
            Gates fill in once a run has started. Pick a program and press Start run to see candidates climb the three rungs.
          </EmptyState>
        </section>
      ) : (
        <GatesFor key={runId} runId={runId} />
      )}
    </Page>
  );
}
