import { cn } from "../../lib/utils.js";

/** Kestrel mark + wordmark, (`h-[15px]` mark, `h-4` wordmark). */
export function KestrelLogo({ withWordmark = true }: { withWordmark?: boolean }) {
  return (
    <>
      <svg viewBox="0 0 32 32" className="h-[15px] w-[15px] shrink-0" aria-hidden>
        <path d="M3 19.5c5.2-1.1 9.4-4.8 13-11.5 1.4 5.2 5.4 8.8 13 10.2-6.4 1.2-10.5 3.9-13 8.8-2.4-4.9-6.6-7.3-13-7.5z" fill="currentColor" />
      </svg>
      {withWordmark && <span className="k-heading-sm leading-none">Kestrel</span>}
    </>
  );
}

function hueOf(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 360;
}

/** Seeded folder avatar (stands in for a generative project avatar). */
export function WorkspaceAvatar({ name, size = 24, className }: { name: string; size?: number; className?: string }) {
  const h = hueOf(name);
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-chip font-sans font-semibold text-white shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12),inset_0_1px_0_rgb(255_255_255/0.2)]",
        className,
      )}
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.46),
        backgroundImage: `linear-gradient(135deg, oklch(66% 0.13 ${h}), oklch(50% 0.14 ${(h + 40) % 360}))`,
      }}
    >
      {name.trim().charAt(0).toUpperCase() || "·"}
    </span>
  );
}
