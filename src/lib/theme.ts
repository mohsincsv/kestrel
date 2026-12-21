import { useSyncExternalStore } from "react";
import { apply } from "./appearance-runtime.js";

// localStorage["theme"] = "light" | "dark" | "system" (default dark).
export type ThemeMode = "light" | "dark" | "system";

const listeners = new Set<() => void>();

function read(): ThemeMode {
  try {
    const v = localStorage.getItem("theme");
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {
    // ignore
  }
  return "dark";
}

export function reapplyAppearance(): void {
  apply();
}

export function setThemeMode(v: ThemeMode): void {
  try {
    localStorage.setItem("theme", v);
  } catch {
    // ignore
  }
  reapplyAppearance();
  listeners.forEach((l) => l());
}

export function useThemeMode(): ThemeMode {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      const onStorage = (e: StorageEvent) => e.key === "theme" && cb();
      window.addEventListener("storage", onStorage);
      return () => {
        listeners.delete(cb);
        window.removeEventListener("storage", onStorage);
      };
    },
    read,
    () => "dark",
  );
}

// Follow the OS when theme = system.
if (typeof window !== "undefined") {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (read() === "system") reapplyAppearance();
  });
}
