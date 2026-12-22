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

export interface StepPoint {
  x: number;
  score: number;
  /** What a pointer or a screen reader gets for this point. */
  title: string;
  /** A moment the head moved, drawn in the frontier's amber. */
  marked?: boolean;
  /** Printed beside the point. */
  label?: string;
}

/** A score that holds until something beats it. Up is always better, so a score that should fall is drawn flipped. */
export function StepChart({ points, direction, unit, label, ends, className }: { points: StepPoint[]; direction: Direction; unit?: string | null; label: string; ends: [string, string?]; className?: string }) {
  if (points.length === 0) return null;
  const W = 960;
  const H = 230;
  const L = 56;
  const R = 16;
  const T = 26;
  const B = 28;
  const [lo, hi] = extent(points.map((p) => p.score));
  const first = points[0].x;
  const span = Math.max(1, points[points.length - 1].x - first);
  const x = (v: number) => (points.length === 1 ? (L + W - R) / 2 : L + ((v - first) / span) * (W - L - R));
  const y = (v: number) => {
    const t = (v - lo) / (hi - lo);
    return T + (direction === "minimize" ? t : 1 - t) * (H - T - B);
  };
  const d = points.map((p, i) => (i === 0 ? `M${x(p.x)},${y(p.score)}` : `H${x(p.x)}V${y(p.score)}`)).join("");
  const ticks = [lo, (lo + hi) / 2, hi];
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${W} ${H}`} className={cn("w-full", className)}>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke="var(--border)" />
          <text x={L - 8} y={y(t) + 4} textAnchor="end" className="k-num fill-muted-foreground" fontSize={11}>
            {fmtScore(t)}
          </text>
        </g>
      ))}
      <line x1={L} x2={W - R} y1={H - B} y2={H - B} stroke="var(--border-strong)" />
      <text x={L} y={11} className="fill-muted-foreground" fontSize={12}>
        {unit ? `Score in ${unit}, better is up` : "Score, better is up"}
      </text>
      <text x={L} y={H - 8} className="k-num fill-muted-foreground" fontSize={11}>
        {ends[0]}
      </text>
      {points.length > 1 && ends[1] && (
        <text x={W - R} y={H - 8} textAnchor="end" className="k-num fill-muted-foreground" fontSize={11}>
          {ends[1]}
        </text>
      )}
      {points.length > 1 && <path d={d} fill="none" stroke={INK} strokeWidth={2} strokeLinejoin="round" />}
      {[...points.entries()].sort(([, a], [, b]) => Number(a.marked ?? false) - Number(b.marked ?? false)).map(([i, p]) => (
        <g key={i} data-point={p.x}>
          <circle cx={x(p.x)} cy={y(p.score)} r={p.marked ? 5 : 3} fill={p.marked ? AMBER : INK} stroke="var(--background)" strokeWidth={p.marked ? 2 : 0} />
          {p.label && (
            <text x={x(p.x) - 8} y={y(p.score) - 8} textAnchor={i === 0 ? "start" : "end"} className="k-num fill-foreground" fontSize={11}>
              {p.label}
            </text>
          )}
          <circle cx={x(p.x)} cy={y(p.score)} r={14} fill="transparent">
            <title>{p.title}</title>
          </circle>
        </g>
      ))}
    </svg>
  );
}

export function ScoreChart({ points, direction, unit }: { points: ScorePoint[]; direction: Direction; unit?: string | null }) {
  if (points.length === 0) return null;
  return (
    <StepChart
      label="Score by epoch"
      direction={direction}
      unit={unit}
      ends={[epochLabel(points[0].epoch), epochLabel(points[points.length - 1].epoch)]}
      points={points.map((p, i) => ({ x: p.epoch, score: p.score, title: `${epochLabel(p.epoch)}: score ${fmtScore(p.score)}${unit ? ` ${unit}` : ""}`, marked: i === points.length - 1 }))}
    />
  );
}

export interface Share {
  name: string;
  amount: number;
  text: string;
  tone: "work" | "verify" | "promote" | "quiet";
  hint?: string;
}

const SHARE_FILL: Record<Share["tone"], string> = { work: "bg-data", verify: "bg-verifier", promote: "bg-frontier", quiet: "bg-foreground/25" };

/** One total split into parts: a bar, and under it every part with its amount and share. */
export function ShareBar({ parts, label }: { parts: Share[]; label: string }) {
  const total = parts.reduce((sum, p) => sum + p.amount, 0);
  if (total <= 0) return null;
  return (
    <div>
      <div role="img" aria-label={`${label}: ${parts.map((p) => `${p.name} ${p.text}`).join(", ")}`} className="flex h-2 gap-[2px]">
        {parts.map((p) => p.amount > 0 && <span key={p.name} title={`${p.name}: ${p.text}`} className={cn("block min-w-[2px] rounded-full", SHARE_FILL[p.tone])} style={{ flexGrow: p.amount / total, flexBasis: 0 }} />)}
      </div>
      <ul className="mt-2.5 flex flex-col gap-1">
        {parts.map((p) => (
          <li key={p.name} data-share={p.name} className="grid grid-cols-[0.75rem_1fr_auto_3rem] items-baseline gap-x-1 text-body">
            <span className={cn("size-2 self-center rounded-[2px]", SHARE_FILL[p.tone])} />
            <span className="min-w-0">
              {p.name}
              {p.hint && <span className="text-muted-foreground">, {p.hint}</span>}
            </span>
            <span className="k-num">{p.text}</span>
            <span className="k-num text-right text-muted-foreground">{Math.round((p.amount / total) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
