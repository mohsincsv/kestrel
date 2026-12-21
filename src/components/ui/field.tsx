import type { ReactNode } from "react";
import { cn } from "../../lib/utils.js";

export const INPUT =
  "flex k-row w-full rounded-keycap border border-border bg-surface-1 px-3 py-1.5 text-body text-foreground shadow-recess transition-[border-color,box-shadow] duration-150 ease-out-soft placeholder:text-muted-foreground/70 hover:border-border-strong focus-visible:border-border-strong focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-45";

export function Field({ label, hint, error, children, className }: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode; className?: string }) {
  return (
    <label className={cn("block", className)}>
      <span className="mb-1.5 block text-body font-medium text-foreground">{label}</span>
      {children}
      {error ? <span role="alert" className="mt-1.5 block text-note leading-5 text-fault-ink">{error}</span> : hint ? <span className="mt-1.5 block text-note leading-5 text-muted-foreground">{hint}</span> : null}
    </label>
  );
}
