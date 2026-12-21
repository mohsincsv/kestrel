import { cn } from "../../lib/utils.js";

export function Meter({ value, cap, label, className }: { value: number; cap: number; label?: string; className?: string }) {
  const ratio = cap > 0 ? Math.min(1, value / cap) : value > 0 ? 1 : 0;
  const tone = ratio >= 0.9 ? "bg-fault" : ratio >= 0.7 ? "bg-frontier" : "bg-verifier";
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={cap}
      aria-valuenow={Math.min(value, cap)}
      className={cn("k-recess-soft h-2 w-full overflow-hidden rounded-full", className)}
    >
      <div className={cn("h-full rounded-full transition-[width] duration-300", tone)} style={{ width: `${Math.max(ratio > 0 ? 3 : 0, ratio * 100)}%` }} />
    </div>
  );
}
