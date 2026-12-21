import { useReducedMotionConfig } from "motion/react";
import { type RefObject, useEffect, useId, useRef } from "react";
import { cn } from "../../lib/utils.js";
import { hash, type Silhouette, silhouetteOf } from "../swarm/identity.js";

// A crew member's face in 2D: the silhouette its swarm graph unit has, grey, with two eyes that blink. Working faces bob; a faulted one has red eyes; an idle unit
// in Crew control is dimmed. Reduced motion (Kestrel's setting, else the system's) keeps them still.

export type FaceState = "working" | "ready" | "fault" | "idle";

const BODY: Record<Silhouette, string> = {
  squircle: "M11 4h10c5.2 0 7 1.8 7 7v10c0 5.2-1.8 7-7 7H11c-5.2 0-7-1.8-7-7V11c0-5.2 1.8-7 7-7z",
  capsule: "M16 3c4.4 0 8 3.6 8 8v10c0 4.4-3.6 8-8 8s-8-3.6-8-8V11c0-4.4 3.6-8 8-8z",
  hex: "M16 3l11.5 6.5v13L16 29 4.5 22.5v-13z",
  octagon: "M11.2 3.5h9.6l6.7 6.7v9.6l-6.7 6.7h-9.6l-6.7-6.7v-9.6z",
  shield: "M5.5 4.5h21V15c0 6.6-4.8 11.3-10.5 14C10.3 26.3 5.5 21.6 5.5 15z",
  drop: "M16 2.5c3.4 5 10.5 8.6 10.5 16a10.5 10.5 0 0 1-21 0c0-7.4 7.1-11 10.5-16z",
  diamond: "M16 2.5L29.5 16 16 29.5 2.5 16z",
  circle: "M16 3a13 13 0 1 1 0 26 13 13 0 0 1 0-26z",
};

/** Where the eyes sit on each silhouette (their top edge), so they look centred on a pointed or tall shape. */
const EYE_Y: Partial<Record<Silhouette, number>> = { drop: 15, shield: 12, diamond: 13.5, hex: 13 };

/** The art's own scale-up, so a silhouette fills its box like an avatar. */
const ZOOM = "translate(16 16) scale(1.14) translate(-16 -16)";

const BLINK: Keyframe[] = [
  { offset: 0, transform: "scaleY(1)" },
  { offset: 0.93, transform: "scaleY(1)", easing: "ease" },
  { offset: 0.95, transform: "scaleY(0.12)", easing: "ease" },
  { offset: 1, transform: "scaleY(1)" },
];
const BOB: Keyframe[] = [
  { transform: "translateY(0)", easing: "ease-in-out" },
  { transform: "translateY(-5.3%)", easing: "ease-in-out" },
  { transform: "translateY(0)" },
];

// Web Animations on HTML boxes, not CSS animations or SVG groups: React listens for animationiteration, which makes
// Chromium tick every CSS animation on the main thread to fire it, and an SVG group's transform stays on the main thread
// whenever the page is zoomed (--ui-zoom). These run on the compositor; u19-faces.ts measures it.
function useLoop(ref: RefObject<HTMLElement | null>, frames: Keyframe[] | null, duration: number, delay: number): void {
  const still = useReducedMotionConfig();
  useEffect(() => {
    if (!frames || still || !ref.current) return;
    const run = ref.current.animate(frames, { duration, delay, iterations: Infinity });
    return () => run.cancel();
  }, [ref, frames, still, duration, delay]);
}

export function AgentFace({ id, name, size = 20, state = "ready", className }: { id: string; name: string; size?: number; state?: FaceState; className?: string }) {
  const fill = `face-${useId()}`;
  const body = useRef<HTMLSpanElement>(null);
  const eyes = useRef<HTMLSpanElement>(null);
  const shape = silhouetteOf(id);
  const eyeY = EYE_Y[shape] ?? 12.5;
  const phase = -hash(id) * 5000;
  useLoop(eyes, BLINK, 5200, phase);
  useLoop(body, state === "working" ? BOB : null, 1300, phase);
  return (
    <span role="img" aria-label={name} title={name} data-agent-face={id} data-state={state} className={cn("relative inline-flex shrink-0", state === "idle" && "opacity-45 grayscale", className)} style={{ width: size, height: size }}>
      <span ref={body} className="absolute inset-0">
        <svg viewBox="0 0 32 32" width={size} height={size} aria-hidden className="absolute inset-0">
          <defs>
            <linearGradient id={fill} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" style={{ stopColor: "color-mix(in oklab, var(--foreground) 14%, var(--surface-1))" }} />
              <stop offset="1" style={{ stopColor: "color-mix(in oklab, var(--foreground) 7%, var(--surface-1))" }} />
            </linearGradient>
          </defs>
          <path transform={ZOOM} d={BODY[shape]} fill={`url(#${fill})`} stroke="color-mix(in oklab, var(--foreground) 22%, transparent)" strokeWidth="1" strokeLinejoin="round" />
        </svg>
        <span ref={eyes} className="absolute inset-0" style={{ transformOrigin: `50% ${((16 + (eyeY + 2.8 - 16) * 1.14) / 32) * 100}%` }}>
          <svg viewBox="0 0 32 32" width={size} height={size} aria-hidden className="absolute inset-0">
            <g transform={ZOOM} fill={state === "fault" ? "rgb(239 68 68)" : "color-mix(in oklab, var(--foreground) 80%, transparent)"}>
              <rect x="10.5" y={eyeY} width="3.6" height="5.6" rx="1.8" />
              <rect x="17.9" y={eyeY} width="3.6" height="5.6" rx="1.8" />
            </g>
          </svg>
        </span>
      </span>
    </span>
  );
}
