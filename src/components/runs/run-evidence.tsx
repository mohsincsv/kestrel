import { useEffect, useState } from "react";
import type { Direction, PromotionProof, RunDetail, RunReport } from "../../../shared/swarm.js";
import { epochLabel, fmtDuration, fmtScore, fmtScoreUnit, fmtUsd } from "../../../shared/swarm-format.js";
import { endingText, STRATEGY, workerLabel } from "../../../shared/swarm-words.js";
import { swarmApi } from "../../lib/swarm-api.js";
import { ShareBar, StepChart, type StepPoint } from "../ui/charts.js";
import { Notice, Panel } from "../ui/page.js";

/** The run's report, read again whenever a wave ends or the head moves. */
function useReport(run: RunDetail): { report: RunReport | null; error: string | null } {
  const [report, setReport] = useState<RunReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    swarmApi.report(run.id).then(
      (r) => alive && (setReport(r.report), setError(null)),
      (err: unknown) => alive && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      alive = false;
    };
  }, [run.id, run.promotions, run.wavesRun, run.status]);
  return { report, error };
}

const gain = (share: number) => (Number.isFinite(share) && share !== null ? `${Number((share * 100).toFixed(1))}% better` : "better");

function madeBy(p: PromotionProof): string {
  const who = p.brief ? `Worker ${workerLabel(p.trajectoryId)}, asked to ${STRATEGY[p.brief.strategy]}` : /-syn$/.test(p.trajectoryId) ? "A pass that combined several winners" : `Worker ${workerLabel(p.trajectoryId)}`;
  const from = !p.builtOn ? "" : "epoch" in p.builtOn ? `, working from ${epochLabel(p.builtOn.epoch)}` : `, working from a design island ${p.builtOn.island + 1} had kept`;
  return `${who}${from}${p.whole ? ". It replaced the old head whole" : ""}.`;
}

function Lineage({ run }: { run: RunDetail }) {
  const { report, error } = useReport(run);
  const unit = report?.program.unit;
  return (
    <Panel title="How the head got here">
      {error && <Notice tone="warn">Kestrel could not read this run's report: {error}.</Notice>}
      {report && (
        <div className="flex flex-col gap-4">
          <ol data-lineage className="flex flex-col">
            <li className="grid grid-cols-[3rem_1fr] items-baseline gap-x-2 pb-3">
              <span className="k-epoch justify-self-start">{epochLabel(run.startEpoch)}</span>
              <span className="text-body">
                <span className="k-num font-semibold">{fmtScoreUnit(run.startScore, unit)}</span>
                <span className="text-muted-foreground"> when the run started</span>
              </span>
            </li>
            {report.promotions.map((p) => (
              <li key={p.epoch} data-lineage-epoch={p.epoch} className="grid grid-cols-[3rem_1fr] items-baseline gap-x-2 border-t border-(--hairline) py-3">
                <span className="k-epoch justify-self-start">{epochLabel(p.epoch)}</span>
                <div className="min-w-0 text-body leading-5">
                  <p>
                    <span className="k-num font-semibold">{fmtScoreUnit(p.score, unit)}</span>
                    <span className="text-muted-foreground"> read beside the old head's </span>
                    <span className="k-num">{fmtScore(p.over)}</span>, <span className="text-verifier-ink">{gain(p.gain)}</span>
                  </p>
                  <p className="text-muted-foreground">{madeBy(p)}</p>
                  {p.brief?.angle && <p className="text-muted-foreground">Where it looked: {p.brief.angle}</p>}
                  {p.changes.length > 0 && <p className="k-num text-note [overflow-wrap:anywhere]">{p.changes.map((c) => `${c.change} ${c.path}`).join(", ")}</p>}
                </div>
              </li>
            ))}
          </ol>
          {report.promotions.length === 0 && <p className="text-body text-muted-foreground">{run.status === "running" ? `Nothing has beaten ${epochLabel(run.startEpoch)} yet.` : `Nothing beat ${epochLabel(run.startEpoch)}.`}</p>}
          {report.endings.length > 0 && (
            <div>
              <h4 className="k-label mb-1">How the other workers ended</h4>
              <ul data-endings className="flex flex-col gap-0.5 text-body text-muted-foreground">
                {report.endings.map((e) => (
                  <li key={`${e.reason} ${e.rung}`} className="[overflow-wrap:anywhere]">{endingText(e)}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}

function Costs({ run }: { run: RunDetail }) {
  const cost = run.cost;
  if (!cost) return null;
  const workers = run.waves.reduce((n, w) => n + w.trajectories.length, 0);
  const running = run.status === "running";
  // Sums of floating point prices leave dust behind, which is no money at all.
  const usd = (n: number) => (n < 1e-9 ? 0 : n);
  const time = (name: string, ms: number, tone: "work" | "verify" | "promote" | "quiet") => ({ name, amount: ms, text: fmtDuration(ms), tone });
  const money = (name: string, n: number, tone: "verify" | "promote" | "quiet") => ({ name, amount: usd(n), text: fmtUsd(usd(n)), tone });
  const verified = run.coverage?.verified ?? 0;
  return (
    <Panel title="Where the time and money went">
      <div data-run-costs className="flex flex-col gap-5">
        <div>
          <h4 className="k-label mb-2">Time</h4>
          <ShareBar
            label="Time"
            parts={[time("Workers working", cost.workMs, "work"), time("Judging on the rungs", cost.verifyMs, "verify"), time("Measuring against the head", cost.promoteMs, "promote"), time("Waiting for a free slot", cost.queueMs + cost.verifyWaitMs, "quiet")]}
          />
          <p className="k-meta mt-2">Added up over {workers} {workers === 1 ? "worker" : "workers"}. {running ? "So far the run has taken" : "The run took"} {fmtDuration((run.endedAt ?? Date.now()) - run.startedAt)}.</p>
        </div>
        <div>
          <h4 className="k-label mb-2">Money</h4>
          {usd(run.spendUsd) === 0 ? (
            <p className="k-meta">No model call has been paid for.</p>
          ) : (
            <ShareBar label="Money" parts={[money(running ? "Passed, or still going" : "Changes that passed", cost.usd - cost.wastedUsd, "verify"), money("Work that did not pass", cost.wastedUsd, "quiet"), money("Combining winners", run.spendUsd - cost.usd, "promote")]} />
          )}
          {verified > 0 && run.spendUsd > 0 && <p className="k-meta mt-2">{fmtUsd(run.spendUsd / verified)} for each distinct change that passed.</p>}
        </div>
      </div>
    </Panel>
  );
}

function coveragePoints(run: RunDetail): StepPoint[] {
  const points: StepPoint[] = [{ x: 0, score: run.startScore, title: `Start: ${epochLabel(run.startEpoch)}, score ${fmtScore(run.startScore)}` }];
  let epoch = run.startEpoch;
  for (const { wave, stats } of run.waves) {
    if (!stats?.coverage) continue;
    const spent = stats.spendUsd === undefined ? "" : `, ${fmtUsd(stats.spendUsd)} spent`;
    points.push({ x: stats.coverage.tried, score: stats.bestScore, marked: stats.epoch > epoch, title: `After wave ${wave}: ${stats.coverage.tried} tried, ${stats.coverage.verified} passed, best score ${fmtScore(stats.bestScore)} at ${epochLabel(stats.epoch)}${spent}` });
    epoch = stats.epoch;
  }
  if (points.length > 1) points[points.length - 1].label = `${epochLabel(epoch)}, ${fmtScore(run.bestScore)}`;
  return points;
}

function Coverage({ run, direction, unit }: { run: RunDetail; direction: Direction; unit?: string | null }) {
  const points = coveragePoints(run);
  if (points.length < 2) return null;
  const tried = points[points.length - 1].x;
  return (
    <Panel title="Best score against changes tried">
      <div data-coverage-chart>
        <StepChart label={`Best score against distinct changes tried, ${tried} in all`} points={points} direction={direction} unit={unit} ends={["0 tried", `${tried} tried`]} />
        <p className="k-meta mt-1">One point a wave, amber where the head moved. A long flat end suggests that more waves of the same kind will not help.</p>
      </div>
    </Panel>
  );
}

/** What a run proved, what it cost and whether more of it would help, from the run's own record. */
export function RunEvidence({ run, direction, unit }: { run: RunDetail; direction: Direction; unit?: string | null }) {
  return (
    <>
      <div className="grid items-start gap-4 @min-[64rem]:grid-cols-[1fr_22rem]">
        <Lineage run={run} />
        <Costs run={run} />
      </div>
      <Coverage run={run} direction={direction} unit={unit} />
    </>
  );
}
