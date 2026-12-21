import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/utils.js";

// Button, class strings as in the design system
export const buttonVariants = cva(
  "inline-flex select-none items-center justify-center gap-2 whitespace-nowrap font-sans font-medium transition-[transform,box-shadow,background-color,color,border-color,opacity] duration-150 ease-out-soft active:scale-[0.97] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "k-plate-accent hover:brightness-[1.06]",
        outline: "k-plate text-foreground hover:border-border-strong active:shadow-recess",
        soft: "k-keycap text-foreground active:scale-100 transition-[transform,box-shadow,background-image,color,border-color,filter] duration-[180ms] ease-[cubic-bezier(0.34,1.56,0.64,1)] active:duration-[40ms] active:ease-linear",
        ghost:
          "border border-transparent bg-transparent text-foreground/70 hover:bg-foreground/[0.06] hover:text-foreground",
        secondary: "border border-transparent bg-surface-2 text-foreground hover:bg-surface-hover",
        destructive:
          "border border-fault/25 bg-fault/10 text-fault-ink hover:bg-fault/15",
      },
      size: {
        default: "h-9 rounded-keycap px-3.5 text-lead",
        sm: "h-8 rounded-keycap px-3 text-body",
        lg: "h-11 rounded-plate px-5 text-lead",
        icon: "size-9 rounded-keycap p-0",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export interface ButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className, variant, size, type = "button", ...props },
  ref,
) {
  return <button ref={ref} type={type} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
});

/** Small hover icon button used in message action rows. */
export const IconBtn = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }
>(function IconBtn({ className, active, type = "button", ...props }, ref) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        "inline-flex size-6 flex-none items-center justify-center rounded-keycap text-foreground/30 transition-colors duration-150 ease-out-soft hover:bg-foreground/[0.05] hover:text-foreground/80 focus-visible:outline-none focus-visible:text-foreground/80 [&_svg]:size-[14px]",
        active && "text-foreground",
        className,
      )}
      {...props}
    />
  );
});

/** Composer icon button. */
export const ComposerIconButton = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }
>(function ComposerIconButton({ className, active, type = "button", ...props }, ref) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        "inline-flex size-8 shrink-0 items-center justify-center rounded-keycap text-muted-foreground transition-[background-color,color,transform] duration-150 ease-out-soft hover:bg-foreground/[0.05] hover:text-foreground active:scale-[0.94] disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4",
        active && "bg-foreground/[0.07] text-foreground",
        className,
      )}
      {...props}
    />
  );
});

const BADGE_TONES = {
  failed: "k-tone-bad",
  active: "k-tone-ok",
  pending: "k-tone-warn",
  info: "k-tone-info",
  violet: "k-tone-run",
  neutral: "k-tone-idle",
} as const;

export function Badge({
  tone = "neutral",
  className,
  children,
}: {
  tone?: keyof typeof BADGE_TONES;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <span
      className={cn(
        "k-pill k-num",
        BADGE_TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

const DOT_TONES = {
  idle: "bg-foreground/30",
  active: "bg-verifier",
  pending: "bg-frontier",
  failed: "bg-fault",
  info: "bg-data",
} as const;

export function Dot({ tone = "idle", live, className }: { tone?: keyof typeof DOT_TONES; live?: boolean; className?: string }) {
  return <span className={cn("size-1.5 shrink-0 rounded-full", DOT_TONES[tone], live && "animate-pulse", className)} />;
}
