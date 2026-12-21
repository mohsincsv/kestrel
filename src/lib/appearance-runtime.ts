// Kestrel's appearance runtime: turns the saved settings (theme, colours, fonts, text size, motion) into CSS variables,
// classes and attributes on <html>. Settings live in localStorage["kestrel:appearance"]; the light/dark choice lives in
// localStorage["theme"] ("light" | "dark" | "system", default dark).
import { PRESETS, type Preset, type PresetColors, type PresetMode } from "./presets.js";

export type { Preset, PresetColors };
export type AppearanceMode = PresetMode;
export type ThemePref = "light" | "dark" | "system";

export interface FontChoice {
  id: string;
  label: string;
  stack: string;
}

export interface ModeStyle {
  preset: string;
  uiFont: string;
  codeFont: string;
  accent?: string;
  background?: string;
  foreground?: string;
}

export interface Appearance {
  separateModes: boolean;
  light: ModeStyle;
  dark: ModeStyle;
  uiFontSize: number;
  codeFontSize: number;
  motion: "system" | "reduced" | "full";
  contrast: number;
  translucentSidebar: boolean;
  pointerCursors: boolean;
  fontSmoothing: boolean;
}

export const APPEARANCE_KEY = "kestrel:appearance";
export const APPLIED_EVENT = "kestrel:appearance-applied";
const THEME_KEY = "theme";

const UI_FONTS: FontChoice[] = [
  { id: "geist", label: "Geist", stack: '"Geist Variable", "Geist", ui-sans-serif, system-ui, sans-serif' },
  { id: "system", label: "System", stack: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif' },
  { id: "inter", label: "Inter", stack: '"Inter Variable", "Inter", ui-sans-serif, system-ui, sans-serif' },
  { id: "space-grotesk", label: "Space Grotesk", stack: '"Space Grotesk VF", "Space Grotesk", ui-sans-serif, system-ui, sans-serif' },
];

const CODE_FONTS: FontChoice[] = [
  { id: "geist-mono", label: "Geist Mono", stack: '"Geist Mono Variable", "Geist Mono", ui-monospace, monospace' },
  { id: "system", label: "System", stack: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace' },
  { id: "jetbrains-mono", label: "JetBrains Mono", stack: '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, monospace' },
];

const DEFAULT_STYLE: ModeStyle = { preset: "kestrel", uiFont: "geist", codeFont: "geist-mono" };

const DEFAULTS: Appearance = {
  separateModes: false,
  light: DEFAULT_STYLE,
  dark: DEFAULT_STYLE,
  uiFontSize: 14,
  codeFontSize: 12,
  motion: "system",
  contrast: 50,
  translucentSidebar: false,
  pointerCursors: false,
  fontSmoothing: true,
};

const UI_SIZE = { min: 11, max: 20 };
const CODE_SIZE = { min: 10, max: 20 };

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : lo));

export function normalize(input: unknown): Appearance {
  const o = { ...DEFAULTS, ...((input as Partial<Appearance> | null) ?? {}) };
  return {
    ...o,
    light: { ...DEFAULT_STYLE, ...o.light },
    dark: { ...DEFAULT_STYLE, ...o.dark },
    uiFontSize: clamp(o.uiFontSize, UI_SIZE.min, UI_SIZE.max),
    codeFontSize: clamp(o.codeFontSize, CODE_SIZE.min, CODE_SIZE.max),
    contrast: clamp(o.contrast, 0, 100),
  };
}

export const presets: Preset[] = PRESETS;

export function preset(id: string): Preset {
  return PRESETS.find((p) => p.id === id) ?? PRESETS[0];
}

export function styleFor(a: Appearance, mode: AppearanceMode): ModeStyle {
  return a.separateModes ? a[mode] : a.light;
}

export function colorsFor(style: ModeStyle, mode: AppearanceMode): PresetColors {
  const base = preset(style.preset)[mode];
  return { background: style.background ?? base.background, foreground: style.foreground ?? base.foreground, accent: style.accent ?? base.accent };
}

function luminance(hex: string): number {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? [...h].map((c) => c + c).join("") : h.padEnd(6, "0").slice(0, 6);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(full.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const INK_ON_ACCENT = "#0b0d12";
const PAPER_ON_ACCENT = "#fbf8f1";

/** Text colour for a button painted with `hex`: whichever of warm paper and obsidian reads better. */
export function accentFg(hex: string): string {
  const l = luminance(hex);
  const againstPaper = (luminance(PAPER_ON_ACCENT) + 0.05) / (l + 0.05);
  const againstInk = (l + 0.05) / (luminance(INK_ON_ACCENT) + 0.05);
  return againstInk > againstPaper ? INK_ON_ACCENT : PAPER_ON_ACCENT;
}

function readTheme(): ThemePref {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return t === "light" || t === "system" ? t : "dark";
  } catch {
    return "dark";
  }
}

export function resolveMode(): AppearanceMode {
  const t = readTheme();
  return t === "light" || (t === "system" && !matchMedia("(prefers-color-scheme: dark)").matches) ? "light" : "dark";
}

function cssVars(a: Appearance, mode: AppearanceMode): Record<string, string> {
  const style = styleFor(a, mode);
  const colors = colorsFor(style, mode);
  const ui = UI_FONTS.find((f) => f.id === style.uiFont) ?? UI_FONTS[0];
  const code = CODE_FONTS.find((f) => f.id === style.codeFont) ?? CODE_FONTS[0];
  return {
    "--theme-bg": colors.background,
    "--theme-fg": colors.foreground,
    "--theme-accent": colors.accent,
    "--theme-accent-fg": accentFg(colors.accent),
    "--k": (0.5 + a.contrast / 100).toFixed(2),
    "--font-ui": ui.stack,
    "--font-code": code.stack,
    "--ui-font-size": `${a.uiFontSize}px`,
    "--ui-zoom": (a.uiFontSize / 14).toFixed(4),
    "--code-font-size": `${a.codeFontSize}px`,
  };
}

function readAppearance(): Appearance {
  try {
    return normalize(JSON.parse(localStorage.getItem(APPEARANCE_KEY) || "null"));
  } catch {
    return normalize(null);
  }
}

/** Writes the current settings onto <html>. Safe to call as often as the settings change. */
export function apply(): void {
  const a = readAppearance();
  const mode = resolveMode();
  const root = document.documentElement;
  root.classList.toggle("dark", mode === "dark");
  root.classList.toggle("light", mode === "light");
  root.style.colorScheme = mode;
  for (const [name, value] of Object.entries(cssVars(a, mode))) root.style.setProperty(name, value);
  root.setAttribute("data-motion", a.motion);
  root.setAttribute("data-sidebar", a.translucentSidebar ? "translucent" : "solid");
  root.setAttribute("data-pointer", a.pointerCursors ? "on" : "off");
  root.setAttribute("data-smoothing", a.fontSmoothing ? "on" : "off");
  window.dispatchEvent(new Event(APPLIED_EVENT));
}

export const uiFonts = UI_FONTS;
export const codeFonts = CODE_FONTS;
