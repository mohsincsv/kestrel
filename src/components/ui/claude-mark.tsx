import { cn } from "../../lib/utils.js";

/** Claude's avatar: the terracotta spark, in a rounded tile. */
export function ClaudeMark({ size = 20, className, animated }: { size?: number; className?: string; animated?: boolean }) {
  const rays = 10;
  return (
    <span
      className={cn("inline-flex shrink-0 items-center justify-center rounded-[30%] bg-[#d97757] text-[#fbf2ec]", className)}
      style={{ width: size, height: size }}
      aria-hidden
    >
      <svg
        viewBox="0 0 24 24"
        width={size * 0.7}
        height={size * 0.7}
        className={cn(animated && "animate-[spin_6s_linear_infinite] motion-reduce:animate-none")}
      >
        {Array.from({ length: rays }, (_, i) => (
          <rect
            key={i}
            x="11"
            y="2"
            width="2"
            height={i % 2 === 0 ? 9 : 7}
            rx="1"
            fill="currentColor"
            transform={`rotate(${(360 / rays) * i} 12 12)`}
          />
        ))}
      </svg>
    </span>
  );
}
