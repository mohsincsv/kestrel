// Kestrel's notification sounds, synthesized by scripts/make-sounds.mjs into public/sounds/.
export const SOUNDS = [
  "lease-tick",
  "prune-tap",
  "feed-note",
  "select-click",
  "frontier-chime",
  "steer-bell",
  "gate-pass",
  "run-done",
  "bench-open",
] as const;
export type SoundName = (typeof SOUNDS)[number];

const cache = new Map<SoundName, HTMLAudioElement>();

export function playSound(name: SoundName, volume = 0.5): void {
  try {
    let base = cache.get(name);
    if (!base) {
      base = new Audio(`/sounds/${name}.wav`);
      base.preload = "auto";
      cache.set(name, base);
    }
    // Clone so rapid repeats overlap instead of restarting.
    const node = base.cloneNode(true) as HTMLAudioElement;
    node.volume = Math.max(0, Math.min(1, volume));
    void node.play().catch(() => {});
  } catch {
    // Audio is a nicety; never let it break the UI.
  }
}

// One global alert sound (default "gate-pass"; "none" = silent). An unknown saved id falls back to the default.
const LS_ALERT = "kestrel:alert-sound";
export type AlertSound = SoundName | "none";

export function getAlertSound(): AlertSound {
  try {
    const v = localStorage.getItem(LS_ALERT);
    if (v === "none" || (SOUNDS as readonly string[]).includes(v ?? "")) return v as AlertSound;
  } catch {
    // ignore
  }
  return "gate-pass";
}

export function setAlertSound(id: AlertSound): void {
  try {
    localStorage.setItem(LS_ALERT, id);
  } catch {
    // ignore
  }
}

export function playAlert(volume = 0.5): void {
  const id = getAlertSound();
  if (id !== "none") playSound(id, volume);
}
