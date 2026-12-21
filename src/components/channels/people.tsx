import { useCallback, useEffect, useMemo, useRef } from "react";
import type { ActorKind } from "../../../shared/types.js";
import { cn } from "../../lib/utils.js";
import { type CrewMember, useChannels } from "../../store/channels.js";
import { AgentFace } from "../ui/agent-face.js";
import { Icon } from "../ui/icon.js";

let crewRequest: Promise<void> | null = null;

export interface People {
  crew: CrewMember[];
  nameOf(kind: ActorKind, id: string): string;
}

export function usePeople(): People {
  const crew = useChannels((s) => s.crew);
  useEffect(() => {
    if (crew.length || crewRequest) return;
    crewRequest = useChannels
      .getState()
      .loadCrew()
      .catch(() => {
        crewRequest = null;
      });
  }, [crew.length]);
  const nameOf = useCallback(
    (kind: ActorKind, id: string) => (kind === "human" ? "You" : (crew.find((a) => a.id === id)?.name ?? id)),
    [crew],
  );
  return useMemo(() => ({ crew, nameOf }), [crew, nameOf]);
}

export function ActorAvatar({ kind, id, name, size = 20, className }: { kind: ActorKind; id: string; name: string; size?: number; className?: string }) {
  if (kind === "human") {
    return (
      <span
        role="img"
        aria-label={name}
        title={name}
        className={cn("inline-flex shrink-0 items-center justify-center rounded-full bg-foreground/[0.08] text-foreground/65", className)}
        style={{ width: size, height: size }}
      >
        <Icon name="user-round" size={Math.round(size * 0.55)} />
      </span>
    );
  }
  return <AgentFace id={id} name={name} size={size} className={className} />;
}

export function usePoll(fn: () => Promise<unknown> | void, delayMs: number): void {
  const ref = useRef(fn);
  useEffect(() => {
    ref.current = fn;
  });
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const tick = async () => {
      if (!document.hidden) await Promise.resolve(ref.current()).catch(() => {});
      if (!stopped) timer = window.setTimeout(tick, delayMs);
    };
    void tick();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [delayMs]);
}

export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}
