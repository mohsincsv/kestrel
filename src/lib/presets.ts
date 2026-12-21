// The six palettes Settings → Appearance offers. Each has a light and a dark set of three colours; every other
// surface colour is mixed from these by the tokens in styles/tokens.css.

export type PresetMode = "light" | "dark";

export interface PresetColors {
  background: string;
  foreground: string;
  accent: string;
}

export interface Preset {
  id: string;
  label: string;
  light: PresetColors;
  dark: PresetColors;
}

export const PRESETS: Preset[] = [
  { id: "kestrel", label: "Kestrel", light: { background: "#f4f1ea", foreground: "#17150f", accent: "#d97706" }, dark: { background: "#0b0d12", foreground: "#e8e4da", accent: "#d97706" } },
  { id: "obsidian", label: "Obsidian", light: { background: "#f6f7f6", foreground: "#0c1210", accent: "#047857" }, dark: { background: "#07090a", foreground: "#dde6e1", accent: "#10b981" } },
  { id: "paper", label: "Paper", light: { background: "#eee7d8", foreground: "#2b241a", accent: "#9a3f1d" }, dark: { background: "#1a1610", foreground: "#e4d9c3", accent: "#d98b5f" } },
  { id: "midnight", label: "Midnight", light: { background: "#eef1f7", foreground: "#0d1730", accent: "#2f5fa8" }, dark: { background: "#090e1c", foreground: "#d3dcf0", accent: "#5b8bd0" } },
  { id: "aurora", label: "Aurora", light: { background: "#edf4f0", foreground: "#0e2019", accent: "#097a5b" }, dark: { background: "#08130f", foreground: "#d0e9df", accent: "#34d3a3" } },
  { id: "ember", label: "Ember", light: { background: "#f7ede4", foreground: "#2a140b", accent: "#c2410c" }, dark: { background: "#160d09", foreground: "#efd9ca", accent: "#f06a2c" } },
];
