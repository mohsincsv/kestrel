import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Kestrel's named sizes, radii, shadows and fixed heights are theme tokens and k- utilities. tailwind-merge has to know
// them, or it takes text-body for a colour and drops the size (and keeps two heights when a row sets its own).
const twMerge = extendTailwindMerge<"k-height">({
  extend: {
    theme: {
      text: ["micro", "note", "body", "lead"],
      radius: ["chip", "keycap", "plate", "overlay"],
      shadow: ["elev-1", "elev-2", "elev-3", "recess"],
    },
    classGroups: { "k-height": ["k-row", "k-tab", "k-bar", "k-control"] },
    conflictingClassGroups: { "k-height": ["h"], h: ["k-height"] },
  },
});

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const s = Math.round(diff / 1000);
  if (s < 45) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d}d`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}
