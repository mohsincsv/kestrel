import { motion } from "motion/react";
import { Dialog as RDialog, DropdownMenu as RMenu, Tooltip as RTooltip } from "radix-ui";
import { forwardRef, useId, type ButtonHTMLAttributes, type ComponentProps, type ReactNode } from "react";
import { cn } from "../../lib/utils.js";
import { Icon } from "./icon.js";

// Shared primitives, class strings as in the design system

/** Sidebar and title bar icon button. */
export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement>>(function IconButton(
  { className, type = "button", ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        "relative flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-keycap text-muted-foreground outline-none transition-[background-color,color,transform] duration-150 ease-out-soft hover:bg-foreground/[0.05] hover:text-foreground active:scale-[0.94] focus-visible:bg-foreground/[0.05] focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-40",
        className,
      )}
      {...props}
    />
  );
});

export function Tooltip({ content, side = "bottom", children }: { content: ReactNode; side?: "top" | "bottom" | "left" | "right"; children: ReactNode }) {
  return (
    <RTooltip.Root>
      <RTooltip.Trigger asChild>{children}</RTooltip.Trigger>
      <RTooltip.Portal>
        <RTooltip.Content
          side={side}
          sideOffset={6}
          className="z-50 max-w-xs animate-fade-in overflow-hidden rounded-keycap border border-border bg-popover px-2 py-1 font-sans text-note leading-snug text-foreground/85 shadow-elev-1"
        >
          {content}
        </RTooltip.Content>
      </RTooltip.Portal>
    </RTooltip.Root>
  );
}

export const TooltipProvider = RTooltip.Provider;

/** Custom switch. `inCard` sizes it for a settings card with a hairline border. */
export function Switch({
  checked,
  onCheckedChange,
  disabled,
  inCard = true,
  ...rest
}: { checked: boolean; onCheckedChange: (v: boolean) => void; disabled?: boolean; inCard?: boolean; "aria-label"?: string; id?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "group relative inline-flex h-6 w-10 shrink-0 items-center rounded-full border transition-[background-color,border-color,box-shadow] duration-150 ease-out-soft focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-45",
        inCard
          ? checked
            ? "switch-track-on"
            : "switch-track-off"
          : checked
            ? "border-transparent bg-primary"
            : "border-border-strong bg-surface-hover shadow-recess",
      )}
      {...rest}
    >
      <span
        className={cn(
          "absolute left-0.5 size-4.5 rounded-full transition-[transform,width,background-color] duration-150 ease-out-soft",
          inCard
            ? checked
              ? "switch-thumb-on translate-x-4 group-enabled:group-active:w-[22px] group-enabled:group-active:translate-x-3"
              : "switch-thumb-off translate-x-0 group-enabled:group-active:w-[22px]"
            : cn("shadow-[0_1px_3px_rgb(0_0_0/0.28)]", checked ? "translate-x-4 bg-primary-foreground" : "translate-x-0 bg-surface-1 dark:bg-foreground/85"),
        )}
      />
    </button>
  );
}

const CHIP_SPRING = { type: "spring", stiffness: 520, damping: 38, mass: 0.6 } as const;
export const NAV_SPRING = { type: "spring", stiffness: 480, damping: 38 } as const;

/** Segmented control with a sliding chip. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  soft = true,
  "aria-label": label,
}: {
  value: T;
  options: Array<{ value: T; label: ReactNode; hint?: ReactNode; disabled?: boolean }>;
  onChange: (v: T) => void;
  soft?: boolean;
  "aria-label"?: string;
}) {
  const id = useId();
  return (
    <div role="group" aria-label={label} className={cn("inline-flex gap-0.5 rounded-plate p-[3px]", soft ? "k-recess-soft" : "k-recess")}>
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={active}
            disabled={o.disabled}
            onClick={() => onChange(o.value)}
            className={cn(
              "relative flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-keycap px-3 outline-none transition-colors duration-150 focus-visible:ring-4 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-45",
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {active && <motion.span layoutId={id} className={cn(soft ? "k-keycap-chip" : "k-plate", "absolute inset-0 rounded-keycap")} transition={CHIP_SPRING} />}
            <span className="relative whitespace-nowrap font-sans text-note font-medium">{o.label}</span>
            {o.hint && <span className="relative text-micro k-num text-muted-foreground">{o.hint}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** Theme radio group: system, light or dark, with a sliding chip. */
export function ThemeToggle({ value, onChange }: { value: string; onChange: (v: "system" | "light" | "dark") => void }) {
  const id = useId();
  const opts = [
    { v: "system" as const, label: "Match system", icon: "monitor" },
    { v: "light" as const, label: "Light", icon: "sun" },
    { v: "dark" as const, label: "Dark", icon: "moon" },
  ];
  return (
    <div role="radiogroup" aria-label="Theme" className="k-recess-soft inline-flex items-center gap-0.5 rounded-keycap p-[3px]">
      {opts.map((o) => {
        const active = value === o.v;
        return (
          <button
            key={o.v}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={o.label}
            title={o.label}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onChange(o.v);
            }}
            className={cn(
              "relative grid h-6 w-7 place-items-center rounded-chip outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/40",
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {active && <motion.span layoutId={id} className="k-keycap-chip absolute inset-0 rounded-chip" transition={CHIP_SPRING} />}
            <Icon name={o.icon} className="relative size-3.5" />
          </button>
        );
      })}
    </div>
  );
}

/* Dropdown menu (5.5) */
export const Menu = RMenu.Root;
export const MenuTrigger = RMenu.Trigger;
export function MenuContent({ className, sideOffset = 4, ...props }: ComponentProps<typeof RMenu.Content>) {
  return (
    <RMenu.Portal>
      <RMenu.Content
        sideOffset={sideOffset}
        className={cn("k-overlay relative z-50 min-w-[10rem] animate-rise-in overflow-hidden rounded-overlay p-1.5 font-sans text-popover-foreground outline-none", className)}
        {...props}
      />
    </RMenu.Portal>
  );
}
export function MenuItem({ className, ...props }: ComponentProps<typeof RMenu.Item>) {
  return (
    <RMenu.Item
      className={cn(
        "relative flex min-h-9 cursor-pointer select-none items-center gap-2.5 rounded-keycap px-2.5 py-1 font-sans text-body text-foreground/80 outline-none transition-colors duration-100 hover:bg-background hover:text-foreground focus:bg-background focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-45 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground focus:[&>svg]:text-foreground",
        className,
      )}
      {...props}
    />
  );
}
export function MenuSeparator() {
  return <RMenu.Separator className="my-1 h-0 border-t border-border/60" />;
}
export function MenuLabel({ children }: { children: ReactNode }) {
  return <RMenu.Label className="px-2.5 pb-1 pt-1.5 font-sans text-note font-medium text-muted-foreground">{children}</RMenu.Label>;
}
export function MenuShortcut({ children }: { children: ReactNode }) {
  return <span className="ml-auto pl-3 text-micro k-num text-muted-foreground">{children}</span>;
}

/* Dialog (5.9) */
export const Dialog = RDialog.Root;
export function DialogContent({
  className,
  children,
  title,
  description,
  showClose = true,
  ...props
}: ComponentProps<typeof RDialog.Content> & { title: ReactNode; description?: ReactNode; showClose?: boolean }) {
  return (
    <RDialog.Portal>
      <RDialog.Overlay className="fixed inset-0 z-50 animate-fade-in bg-black/25 backdrop-blur-[2px]" />
      <RDialog.Content
        className={cn(
          "fixed left-[50%] top-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] animate-rise-in gap-4 rounded-overlay border border-border bg-surface-1 p-6 text-foreground shadow-elev-3 outline-none sm:max-w-lg",
          className,
        )}
        {...props}
      >
        <div className="flex flex-col gap-1 text-center sm:text-left">
          <RDialog.Title className="k-heading-xl leading-tight text-foreground">{title}</RDialog.Title>
          {description ? (
            <RDialog.Description className="text-lead leading-6 text-foreground/80">{description}</RDialog.Description>
          ) : (
            <RDialog.Description className="sr-only">{typeof title === "string" ? title : "Dialog"}</RDialog.Description>
          )}
        </div>
        {children}
        {showClose && (
          <RDialog.Close className="absolute right-4 top-4 flex size-7 items-center justify-center rounded-keycap text-muted-foreground transition-[background-color,color,transform] duration-150 ease-out-soft hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.97] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/30">
            <Icon name="x" className="size-4" />
            <span className="sr-only">Close</span>
          </RDialog.Close>
        )}
      </RDialog.Content>
    </RDialog.Portal>
  );
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd className={cn("k-plate inline-flex h-5 min-w-5 items-center justify-center rounded-chip px-1 font-sans text-micro font-medium text-muted-foreground", className)}>
      {children}
    </kbd>
  );
}

export function IconTile({ icon, size = "lg", className }: { icon: ReactNode; size?: "lg" | "md"; className?: string }) {
  return (
    <span
      className={cn(
        "k-plate-soft flex shrink-0 items-center justify-center text-foreground/75",
        size === "lg" ? "size-9 rounded-keycap [&_svg]:size-[17px]" : "size-8 rounded-keycap [&_img]:size-[18px] [&_svg]:size-4",
        className,
      )}
    >
      {icon}
    </span>
  );
}

export const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad|ipod/i.test(navigator.platform);
export const modKey = (k: string) => (isMac ? `⌘${k}` : `Ctrl+${k}`);
