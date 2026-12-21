import type { Icon as PhosphorIcon } from "@phosphor-icons/react";
import { createElement, forwardRef, type SVGProps } from "react";
import ICONS from "../../lib/icons.json";
import { cn } from "../../lib/utils.js";

// Icon factory: Lucide geometry
// from icons.json, a duotone "tone" fill at 20%, and data-icon/data-i/pathLength
// attributes that desktop.css's hover animations key off.

type Node = [string, Record<string, string | number>];
const TABLE = ICONS as unknown as Record<string, { nodes: Node[]; tone?: string }>;

export type IconWeight = "thin" | "light" | "regular" | "duotone" | "bold" | "fill";
const WEIGHT_STROKE: Record<IconWeight, number> = { thin: 1, light: 1.25, regular: 1.5, duotone: 1.5, bold: 2, fill: 1.5 };
const TONE_OPACITY: Record<IconWeight, number> = { thin: 0, light: 0, regular: 0, duotone: 0.2, bold: 0, fill: 1 };

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "ref"> {
  name: string;
  weight?: IconWeight;
  size?: number;
  mirrored?: boolean;
}

export const Icon = forwardRef<SVGSVGElement, IconProps>(function Icon(
  { name, weight = "duotone", size = 24, color = "currentColor", mirrored, strokeWidth, className, style, children, ...rest },
  ref,
) {
  const def = TABLE[name];
  if (!def && import.meta.env.DEV) console.warn(`[icon] unknown icon "${name}"`);
  const tone = TONE_OPACITY[weight];
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke={color}
      strokeWidth={strokeWidth ?? WEIGHT_STROKE[weight]}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={rest["aria-label"] ? undefined : true}
      data-icon={name}
      className={cn("ui-icon", className)}
      style={mirrored ? { ...style, transform: "scaleX(-1)" } : style}
      {...rest}
    >
      {tone > 0 && def?.tone ? <path className="ui-icon-tone" d={def.tone} fill={color} stroke="none" opacity={tone} /> : null}
      {def?.nodes.map(([tag, attrs], i) => createElement(tag, { key: i, "data-i": i, pathLength: 1, ...attrs }))}
      {children}
    </svg>
  );
});

/** Phosphor icons wrapped the same way: data-icon="ph-<kebab>", duotone default. */
export function PhIcon({
  icon: C,
  name,
  weight = "duotone",
  size = 24,
  className,
  ...rest
}: { icon: PhosphorIcon; name: string; weight?: IconWeight; size?: number; className?: string } & Record<string, unknown>) {
  const dataIcon = `ph-${name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()}`;
  return <C weight={weight} size={size} data-icon={dataIcon} className={cn("ui-icon", className)} {...rest} />;
}
