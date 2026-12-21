import type { ReactNode } from "react";
import { cn } from "../../lib/utils.js";
import { Icon } from "./icon.js";

export function Page({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className={cn("mx-auto flex w-full max-w-[1240px] flex-col gap-6 px-4 py-7 @min-[40rem]:px-8", className)}>{children}</div>
    </div>
  );
}

export function PageHeading({ title, sub, right, kicker }: { title: ReactNode; sub?: ReactNode; right?: ReactNode; kicker?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-1.5">
        {kicker && <span className="k-kicker">{kicker}</span>}
        <h1 className="k-display truncate text-foreground">{title}</h1>
        {sub && <p className="max-w-[72ch] text-lead text-muted-foreground">{sub}</p>}
      </div>
      {right && <div className="flex flex-wrap items-center gap-2">{right}</div>}
    </header>
  );
}

export function SectionHead({ label, count, right, hint }: { label: string; count?: number; right?: ReactNode; hint?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-end justify-between gap-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <h2 className="k-heading text-foreground">{label}</h2>
          {count !== undefined && <span className="k-pill k-tone-idle k-num">{count}</span>}
        </div>
        {hint && <p className="k-meta mt-0.5">{hint}</p>}
      </div>
      {right}
    </div>
  );
}

export function EmptyState({ icon, title, children, action }: { icon: string; title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex animate-fade-in flex-col items-center gap-3 px-6 py-12 text-center">
      <span className="k-plate-soft inline-flex size-11 flex-none items-center justify-center rounded-keycap text-foreground/75 [&_svg]:size-5">
        <Icon name={icon} />
      </span>
      <p className="k-heading text-foreground">{title}</p>
      <p className="max-w-[56ch] text-body leading-6 text-muted-foreground">{children}</p>
      {action && <div className="flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </div>
  );
}

export function Notice({ tone = "bad", children, action }: { tone?: "bad" | "warn" | "info"; children: ReactNode; action?: ReactNode }) {
  const cls = { bad: "k-tone-bad", warn: "k-tone-warn", info: "k-tone-info" }[tone];
  return (
    <div role={tone === "bad" ? "alert" : "status"} className={cn("flex flex-wrap items-center gap-3 rounded-plate border px-3.5 py-2.5 text-body", cls)}>
      <Icon name={tone === "info" ? "info" : "circle-alert"} className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 leading-5">{children}</span>
      {action}
    </div>
  );
}

export function Loading({ children }: { children: ReactNode }) {
  return (
    <div role="status" aria-live="polite" className="flex animate-appear items-center justify-center gap-2.5 py-16 text-body text-muted-foreground">
      <Icon name="loader-2" className="size-4 animate-spin" />
      {children}
    </div>
  );
}

export function Stat({ label, value, unit, caption, tone }: { label: string; value: ReactNode; unit?: string; caption?: ReactNode; tone?: "ok" | "warn" | "bad" }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5 px-4 py-3">
      <span className="k-label truncate">{label}</span>
      <span className={cn("k-num text-[20px] font-semibold leading-none tracking-[-0.01em]", tone === "ok" && "text-verifier-ink", tone === "warn" && "text-frontier-ink", tone === "bad" && "text-fault-ink", !tone && "text-foreground")}>
        {value}
        {unit && <span className="ml-1 text-note font-medium text-muted-foreground">{unit}</span>}
      </span>
      {caption && <span className="k-meta h-4 truncate leading-4">{caption}</span>}
    </div>
  );
}

export function StatStrip({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("k-wash grid grid-cols-2 divide-x divide-border/60 overflow-hidden rounded-overlay @2xl:grid-cols-4", className)}>{children}</div>;
}

export function Panel({ title, right, children, className, flush }: { title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string; flush?: boolean }) {
  return (
    <section className={cn("k-hairline overflow-hidden rounded-overlay", className)}>
      {title && (
        <div className="flex min-h-10 items-center justify-between gap-3 border-b border-(--hairline) px-4 py-2">
          <h3 className="k-kicker">{title}</h3>
          {right}
        </div>
      )}
      <div className={flush ? "" : "p-4"}>{children}</div>
    </section>
  );
}
