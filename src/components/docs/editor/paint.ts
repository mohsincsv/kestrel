import { useSyncExternalStore } from "react";

// Colours for the canvas blocks that draw outside CSS (Vega's SVG, Sigma's WebGL, Excalidraw's export): the theme's
// tokens resolved to rgb() strings, and a hook that changes when the app switches between light and dark.

/** The eight series colours charts and graphs cycle through (Tailwind's 400 shades). */
export const SERIES = ["#34d399", "#fbbf24", "#38bdf8", "#a78bfa", "#fb7185", "#a3e635", "#22d3ee", "#f472b6"];

const isDark = () => document.documentElement.classList.contains("dark");

function subscribe(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
  return () => observer.disconnect();
}

/** True in the dark theme; re-renders on a theme switch. */
export function useDark(): boolean {
  return useSyncExternalStore(subscribe, isDark, () => false);
}

let probe: CanvasRenderingContext2D | null = null;

/** A CSS colour (any syntax the browser knows, `var(...)` included) as rgb channels, painted over the page background at `alpha`. */
export function themeRgb(color: string, alpha = 1): string {
  const span = document.createElement("span");
  span.style.display = "none";
  span.style.color = color;
  document.body.appendChild(span);
  const fg = getComputedStyle(span).color;
  span.style.color = "var(--background)";
  const bg = getComputedStyle(span).color;
  span.remove();
  probe ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!probe) return fg;
  probe.globalAlpha = 1;
  probe.fillStyle = bg;
  probe.fillRect(0, 0, 1, 1);
  probe.globalAlpha = alpha;
  probe.fillStyle = fg;
  probe.fillRect(0, 0, 1, 1);
  const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
}

export const uiFont = () => getComputedStyle(document.body).fontFamily || "ui-sans-serif, system-ui, sans-serif";
