import { useCallback, useMemo, useSyncExternalStore } from "react";
import * as runtimeApi from "./appearance-runtime.js";
import { APPEARANCE_KEY, APPLIED_EVENT, type Appearance, type AppearanceMode, type ModeStyle, type ThemePref } from "./appearance-runtime.js";

// The settings store over the appearance runtime: read, patch, persist, apply.
export type { Appearance, AppearanceMode, ModeStyle, ThemePref };

const LS_APPEARANCE = APPEARANCE_KEY;
const LS_THEME = "theme";
const EVT = "kestrel:appearance-changed";

export const runtime = (): typeof runtimeApi => runtimeApi;

function lsGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

const normalize = runtimeApi.normalize;

export function readAppearance(): Appearance {
  const raw = lsGet(LS_APPEARANCE);
  let parsed: unknown = {};
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    parsed = {};
  }
  return normalize(parsed);
}

export function readTheme(): ThemePref {
  const t = lsGet(LS_THEME);
  return t === "light" || t === "system" || t === "dark" ? t : "dark";
}

function applyNow(): void {
  try {
    runtimeApi.apply();
  } catch {
    // The runtime keeps the previous look on failure.
  }
}

function notify() {
  window.dispatchEvent(new Event(EVT));
}

function write(next: Appearance) {
  try {
    localStorage.setItem(LS_APPEARANCE, JSON.stringify(next));
  } catch {
    // ignore
  }
  notify();
  applyNow();
}

export type AppearancePatch = Partial<Appearance> | ((cur: Appearance) => Partial<Appearance>);

/** Normalize({...current, ...patch}), persist, apply. */
export function writeAppearance(patch: AppearancePatch): void {
  const cur = readAppearance();
  const p = typeof patch === "function" ? patch(cur) : patch;
  write(normalize({ ...cur, ...p }));
}

type ModePatch = { [K in keyof ModeStyle]?: ModeStyle[K] | undefined };

function mergeStyle(base: ModeStyle, patch: ModePatch): ModeStyle {
  const out: Record<string, unknown> = { ...base, ...patch };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out as unknown as ModeStyle;
}

/** Per-mode edit; when modes are not separate, apply to both. */
export function editModeStyle(mode: AppearanceMode, patch: ModePatch): void {
  writeAppearance((cur) => {
    if (!cur.separateModes) {
      const next = mergeStyle(cur.light, patch);
      return { light: next, dark: { ...next } };
    }
    return { [mode]: mergeStyle(cur[mode], patch) } as Partial<Appearance>;
  });
}

export function setSeparateModes(on: boolean): void {
  writeAppearance((cur) => (on ? { separateModes: true, dark: { ...cur.light } } : { separateModes: false }));
}

export function resetAppearance(): void {
  write(normalize({}));
}

export function writeTheme(t: ThemePref): void {
  try {
    localStorage.setItem(LS_THEME, t);
  } catch {
    // ignore
  }
  notify();
  applyNow();
}

function subscribe(cb: () => void) {
  window.addEventListener(EVT, cb);
  window.addEventListener("storage", cb);
  window.addEventListener(APPLIED_EVENT, cb);
  return () => {
    window.removeEventListener(EVT, cb);
    window.removeEventListener("storage", cb);
    window.removeEventListener(APPLIED_EVENT, cb);
  };
}

const snapshot = () => `${lsGet(LS_APPEARANCE) ?? ""}\u0000${lsGet(LS_THEME) ?? ""}`;

/** `[appearance, update, theme, setTheme]`; re-renders on change and on `storage`. */
export function useAppearance(): [Appearance, (patch: AppearancePatch) => void, ThemePref, (t: ThemePref) => void] {
  const snap = useSyncExternalStore(subscribe, snapshot, () => "");
  const appearance = useMemo(() => readAppearance(), [snap]);
  const theme = useMemo(() => readTheme(), [snap]);
  const update = useCallback((p: AppearancePatch) => writeAppearance(p), []);
  const setTheme = useCallback((t: ThemePref) => writeTheme(t), []);
  return [appearance, update, theme, setTheme];
}
