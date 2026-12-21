import type { ReactNode } from "react";
import { cn } from "../../lib/utils.js";
import { IconTile } from "../ui/primitives.js";

// Settings primitives.

export function SettingSection({
  id,
  title,
  description,
  icon,
  badge,
  actions,
  separateCards = false,
  surface = "soft",
  children,
}: {
  id: string;
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  separateCards?: boolean;
  surface?: "soft" | "hairline";
  children?: ReactNode;
}) {
  const surfaceClass =
    surface === "hairline"
      ? "k-hairline divide-y divide-(--hairline) overflow-hidden rounded-overlay empty:hidden"
      : "k-wash divide-y divide-border/60 overflow-hidden rounded-overlay empty:hidden";
  return (
    <section aria-labelledby={`settings-${id}-title`} className="@container/settings [&_button]:shrink-0">
      <header className="pb-2.5 in-data-settings-scroll:sticky in-data-settings-scroll:top-0 in-data-settings-scroll:z-10 in-data-settings-scroll:bg-surface-1">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className={cn("min-w-0", icon ? "flex items-center gap-3" : "space-y-1")}>
            {icon && <IconTile size="lg" icon={icon} />}
            <div className={cn("min-w-0", icon ? "" : "space-y-1")}>
              <div className="flex items-center gap-3">
                <h2 id={`settings-${id}-title`} className="font-sans text-lead font-semibold tracking-tight text-foreground">
                  {title}
                </h2>
                {badge && (
                  <span className="shrink-0 rounded-full bg-surface-2 px-2 py-0.5 font-sans text-micro text-muted-foreground">{badge}</span>
                )}
              </div>
              {description && (
                <p className={cn("max-w-[75ch] font-sans text-muted-foreground", icon ? "mt-0.5 text-note leading-[18px]" : "text-body leading-relaxed")}>
                  {description}
                </p>
              )}
            </div>
          </div>
          {actions && <div className="flex flex-wrap items-center gap-3">{actions}</div>}
        </div>
      </header>
      <div className={separateCards ? "space-y-5 empty:hidden" : surfaceClass}>{children}</div>
    </section>
  );
}

export function SettingGroup({ caption, children }: { caption?: ReactNode; children?: ReactNode }) {
  return (
    <div className="min-w-0">
      {caption && <h3 className="mb-2 px-1 font-sans text-note font-medium text-muted-foreground">{caption}</h3>}
      <div className="k-hairline divide-y divide-(--hairline) overflow-hidden rounded-overlay">{children}</div>
    </div>
  );
}

export function SettingRow({
  icon,
  label,
  description,
  controlId,
  dimmed,
  children,
}: {
  icon?: ReactNode;
  label: ReactNode;
  description?: ReactNode;
  controlId?: string;
  dimmed?: boolean;
  children?: ReactNode;
}) {
  const labelClass = cn("block font-sans text-body font-medium leading-5 text-foreground", controlId && "cursor-pointer");
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-2.5 px-4 py-3.5">
      {icon && <IconTile size="md" icon={icon} className={dimmed ? "opacity-55" : undefined} />}
      <div className={cn("min-w-[12rem] flex-1", dimmed && "opacity-55")}>
        {controlId ? (
          <label htmlFor={controlId} className={labelClass}>
            {label}
          </label>
        ) : (
          <span className={labelClass}>{label}</span>
        )}
        {description && (
          <p className="mt-0.5 max-w-[58ch] text-pretty font-sans text-note leading-[1.45] text-muted-foreground">{description}</p>
        )}
      </div>
      {children && <div className="ml-auto flex shrink-0 items-center">{children}</div>}
    </div>
  );
}

export function SettingInset({ children }: { children?: ReactNode }) {
  return <div className="m-2 mt-0 rounded-plate bg-foreground/[0.035] px-3.5 py-3 dark:bg-foreground/[0.03]">{children}</div>;
}
