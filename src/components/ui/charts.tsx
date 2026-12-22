import type { Direction, ScorePoint } from "../../../shared/swarm.js";
import { cn } from "../../lib/utils.js";
import { epochLabel, fmtScore } from "../../../shared/swarm-format.js";

const INK = "var(--data-ink)";
const AMBER = "var(--accent-amber)";

function extent(values: number[]): [number, number] {
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  return lo === hi ? [lo - 1, hi + 1] : [lo, hi];
}

export function Sparkline({ points, direction, width = 112, height = 28, className }: { points: ScorePoint[]; direction: Direction; width?: number; height?: number; className?: string }) {
  if (points.length === 0) return <span className={cn("k-meta", className)}>No score yet</span>;
  const pad = 3;
  const [lo, hi] = extent(points.map((p) => p.score));
  const x = (i: number) => (points.length === 1 ? width / 2 : pad + (i / (points.length - 1)) * (width - pad * 2));
  // Up always means better, so a minimized score is drawn flipped.
  const y = (v: number) => {
    const t = (v - lo) / (hi - lo);
    return pad + (direction === "minimize" ? t : 1 - t) * (height - pad * 2);
  };
  let d = "";
  points.forEach((p, i) => {
    d += i === 0 ? `M${x(i)},${y(p.score)}` : `H${x(i)}V${y(p.score)}`;
  });
  const last = points[points.length - 1];
  return (
    <svg role="img" aria-label={`Score by epoch, ${points.length} point${points.length === 1 ? "" : "s"}`} width={width} height={height} viewBox={`0 0 ${width} ${height}`} className={className}>
      {points.length > 1 && <path d={d} fill="none" stroke={INK} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />}
      <circle cx={x(points.length - 1)} cy={y(last.score)} r={2.5} fill={AMBER} />
    </svg>
  );
}

export function IslandBars({ bests, direction, className }: { bests: Array<number | null>; direction: Direction; className?: string }) {
  const known = bests.filter((b): b is number => b !== null);
  if (known.length === 0) return null;
  const best = direction === "minimize" ? Math.min(...known) : Math.max(...known);
  const worst = direction === "minimize" ? Math.max(...known) : Math.min(...known);
  return (
    <span className={cn("inline-flex h-5 items-end gap-[3px]", className)} role="img" aria-label={`Best score on each of ${bests.length} islands`}>
      {bests.map((b, i) => {
        const t = b === null ? 0 : best === worst ? 1 : (b - worst) / (best - worst);
        return (
          <span
            key={i}
            title={b === null ? `Island ${i + 1}: empty` : `Island ${i + 1}: best score ${fmtScore(b)}`}
            className={cn("block w-[5px] rounded-[1px]", b === best ? "bg-frontier" : "bg-data/60")}
            style={{ height: `${25 + t * 75}%` }}
          />
        );
      })}
    </span>
  );
}

export function ScoreChart({ points, direction, unit, className }: { points: ScorePoint[]; direction: Direction; unit?: string | null; className?: string }) {
  if (points.length === 0) return null;
  const W = 960;
  const H = 230;
  const L = 56;
  const R = 16;
  const T = 22;
  const B = 28;
  const [lo, hi] = extent(points.map((p) => p.score));
  const first = points[0].epoch;
  const lastEpoch = points[points.length - 1].epoch;
  const span = Math.max(1, lastEpoch - first);
  const x = (epoch: number) => (points.length === 1 ? (L + W - R) / 2 : L + ((epoch - first) / span) * (W - L - R));
  const y = (v: number) => {
    const t = (v - lo) / (hi - lo);
    return T + (direction === "minimize" ? t : 1 - t) * (H - T - B);
  };
  let d = "";
  points.forEach((p, i) => {
    d += i === 0 ? `M${x(p.epoch)},${y(p.score)}` : `H${x(p.epoch)}V${y(p.score)}`;
  });
  const ticks = [lo, (lo + hi) / 2, hi];
  return (
    <svg role="img" aria-label="Score by epoch" viewBox={`0 0 ${W} ${H}`} className={cn("w-full", className)}>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke="var(--border)" strokeDasharray="2 4" />
          <text x={L - 8} y={y(t) + 4} textAnchor="end" className="k-num fill-muted-foreground" fontSize={11}>
            {fmtScore(t)}
          </text>
        </g>
      ))}
      <line x1={L} x2={W - R} y1={H - B} y2={H - B} stroke="var(--border-strong)" />
      {unit && (
        <text x={L} y={10} className="fill-muted-foreground" fontSize={12}>
          {`Score in ${unit}, better is up`}
        </text>
      )}
      <text x={L} y={H - 8} className="k-num fill-muted-foreground" fontSize={11}>
        {epochLabel(first)}
      </text>
      {points.length > 1 && (
        <text x={W - R} y={H - 8} textAnchor="end" className="k-num fill-muted-foreground" fontSize={11}>
          {epochLabel(lastEpoch)}
        </text>
      )}
      {points.length > 1 && <path d={d} fill="none" stroke={INK} strokeWidth={2} strokeLinejoin="round" />}
      {points.map((p, i) => (
        <circle key={p.epoch} cx={x(p.epoch)} cy={y(p.score)} r={i === points.length - 1 ? 4 : 3} fill={i === points.length - 1 ? AMBER : INK}>
          <title>{`${epochLabel(p.epoch)}: score ${fmtScore(p.score)}${unit ? ` ${unit}` : ""}`}</title>
        </circle>
      ))}
    </svg>
  );
}
