import { Popover } from "radix-ui";
import { type MouseEvent, useState } from "react";
import type { ConversationMessage, Delivery, Feeling } from "../../../shared/types.js";
import { cn, relativeTime } from "../../lib/utils.js";
import { type CrewMember, OWNER_ID } from "../../store/channels.js";
import { Markdown } from "../chat/markdown.js";
import { IconBtn } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { Tooltip } from "../ui/primitives.js";
import { groupOutcomes, LIVE_OUTCOMES, type Outcome, type OutcomeGroup, type OutcomeKind } from "./outcomes.js";
import { ActorAvatar, joinNames, type People } from "./people.js";

// A conversation message row and the typing row, which also shows each agent's delivery status.

/** Mirrors kestrel-api's FEELING_EMOJI, so the owner picks from the same set the agents react with. */
export const FEELINGS: Array<{ feeling: Feeling; emoji: string; label: string }> = [
  { feeling: "gratitude", emoji: "🙏", label: "Thanks" },
  { feeling: "love", emoji: "❤️", label: "Love" },
  { feeling: "laughter", emoji: "😂", label: "Laughing" },
  { feeling: "playful", emoji: "😜", label: "Playful" },
  { feeling: "agree", emoji: "👍", label: "Agree" },
  { feeling: "celebrate", emoji: "🎉", label: "Celebrate" },
  { feeling: "looking", emoji: "👀", label: "Looking into it" },
  { feeling: "done", emoji: "✅", label: "Done" },
];

const MENTION_CHIP =
  "[&_a[href^='#mention-']]:rounded-chip [&_a[href^='#mention-']]:bg-foreground/[0.08] [&_a[href^='#mention-']]:px-1 [&_a[href^='#mention-']]:py-px [&_a[href^='#mention-']]:font-medium [&_a[href^='#mention-']]:text-foreground [&_a[href^='#mention-']]:no-underline";

function linkMentions(body: string, crew: CrewMember[]): string {
  const byHandle = new Map<string, CrewMember>();
  for (const a of crew) {
    byHandle.set(a.id.toLowerCase(), a);
    byHandle.set(a.name.toLowerCase(), a);
  }
  return body.replace(/(^|\s)@([\w-]+)/g, (all, pre: string, handle: string) => {
    const agent = byHandle.get(handle.toLowerCase());
    return agent ? `${pre}[@${agent.name}](#mention-${agent.id})` : all;
  });
}

function MessageBody({ body, crew }: { body: string; crew: CrewMember[] }) {
  return (
    <div
      onClick={(e: MouseEvent) => {
        if ((e.target as HTMLElement).closest("a[href^='#mention-']")) e.preventDefault();
      }}
      className={cn("font-sans text-body leading-6 text-foreground/85", MENTION_CHIP)}
    >
      <Markdown text={linkMentions(body, crew)} />
    </div>
  );
}

function ReactionPicker({ onPick, compact }: { onPick: (emoji: string) => void; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Tooltip content="React" side="top">
        <Popover.Trigger asChild>
          <IconBtn aria-label="Add reaction" className={cn("text-foreground/45", compact ? "size-6 rounded-full" : "size-7 rounded-keycap")}>
            <Icon name="smile" />
          </IconBtn>
        </Popover.Trigger>
      </Tooltip>
      <Popover.Portal>
        <Popover.Content side="top" align="end" sideOffset={4} className="k-overlay z-50 flex w-auto max-w-[calc(100vw-2rem)] animate-rise-in flex-wrap gap-0.5 rounded-overlay p-1.5 outline-none">
          {FEELINGS.map((f) => (
            <button
              key={f.emoji}
              type="button"
              aria-label={f.label}
              title={f.label}
              onClick={() => {
                onPick(f.emoji);
                setOpen(false);
              }}
              className="grid size-9 place-items-center rounded-keycap text-[16px] transition-[background-color,transform] duration-150 ease-out-soft hover:bg-background active:scale-[0.94]"
            >
              {f.emoji}
            </button>
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Reactions({ message, people, onToggle }: { message: ConversationMessage; people: People; onToggle: (emoji: string) => void }) {
  if (message.reactions.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1">
      {message.reactions.map((r) => {
        const mine = r.actorIds.includes(OWNER_ID);
        const who = r.actorIds.map((id) => people.nameOf(id === OWNER_ID ? "human" : "agent", id)).join(", ");
        return (
          <Tooltip key={r.emoji} content={who} side="top">
            <button
              type="button"
              data-reaction={r.emoji}
              aria-pressed={mine}
              aria-label={`${r.emoji} ${r.actorIds.length}, ${who}`}
              onClick={() => onToggle(r.emoji)}
              className={cn(
                "k-pill transition-[background-color,border-color,transform] duration-100 ease-snap active:translate-y-px",
                mine ? "border-border-strong bg-foreground/[0.06] text-foreground" : "border-border bg-background text-muted-foreground hover:border-border-strong hover:text-foreground",
              )}
            >
              <span className="text-note leading-none">{r.emoji}</span>
              <span className="k-num">{r.actorIds.length}</span>
            </button>
          </Tooltip>
        );
      })}
      <ReactionPicker compact onPick={onToggle} />
    </div>
  );
}

function MessageActions({ onReact, onReply }: { onReact: (emoji: string) => void; onReply?: () => void }) {
  return (
    <div className="k-overlay animate-pop-in relative flex max-w-full flex-wrap items-center gap-0.5 rounded-plate p-1">
      {FEELINGS.map((f) => (
        <Tooltip key={f.emoji} content={f.label} side="top">
          <IconBtn aria-label={`React ${f.label}`} onClick={() => onReact(f.emoji)} className="size-7 rounded-keycap text-foreground hover:text-foreground">
            <span className="text-body leading-none">{f.emoji}</span>
          </IconBtn>
        </Tooltip>
      ))}
      {onReply && (
        <>
          <span aria-hidden className="mx-1 h-4 w-px bg-border" />
          <Tooltip content="Thread reply" side="top">
            <IconBtn aria-label="Thread reply" onClick={onReply} className="size-7 rounded-keycap text-foreground/60">
              <Icon name="message-square" />
            </IconBtn>
          </Tooltip>
        </>
      )}
    </div>
  );
}

function ThreadSummary({ count, replyActors, people, onOpen }: { count: number; replyActors: ConversationMessage[]; people: People; onOpen: () => void }) {
  const actors = [...new Map(replyActors.map((m) => [`${m.actorKind}:${m.actorId}`, m])).values()].slice(0, 5);
  return (
    <button
      type="button"
      data-thread-summary
      onClick={onOpen}
      className="group/thread relative -ml-1.5 mt-1.5 flex h-8 items-center gap-2 rounded-keycap px-1.5 outline-none transition-colors duration-150 ease-out-soft hover:bg-foreground/[0.04] focus-visible:bg-foreground/[0.04]"
    >
      {actors.length > 0 && (
        <span className="flex gap-0.5">
          {actors.map((m) => (
            <ActorAvatar key={`${m.actorKind}:${m.actorId}`} kind={m.actorKind} id={m.actorId} name={people.nameOf(m.actorKind, m.actorId)} size={20} />
          ))}
        </span>
      )}
      <span className="text-note font-semibold text-foreground/80 group-hover/thread:text-foreground">
        {count} {count === 1 ? "reply" : "replies"}
      </span>
      {replyActors.length > 0 && <span className="text-note text-muted-foreground">Last reply {relativeTime(replyActors[replyActors.length - 1].createdAt)}</span>}
    </button>
  );
}

function TypingDots() {
  return (
    <span aria-hidden className="k-typing flex h-[18px] items-center gap-[3px] rounded-full bg-foreground/[0.07] px-2">
      <span className="size-1 rounded-full bg-foreground/60" />
      <span className="size-1 rounded-full bg-foreground/60" />
      <span className="size-1 rounded-full bg-foreground/60" />
    </span>
  );
}

const SEGMENT: Record<OutcomeKind, { one: string; many: string; detail?: (o: Outcome) => string | null; hint?: string }> = {
  triaging: { one: "is triaging", many: "are triaging", hint: "Reading the message and deciding whether to answer" },
  writing: { one: "is writing", many: "are writing", hint: "Writing a reply in the thread" },
  replied: { one: "replied", many: "replied", hint: "Open the thread" },
  reacted: { one: "reacted", many: "reacted" },
  silent: { one: "stayed quiet", many: "stayed quiet", detail: (o) => (o.kind === "silent" ? (o.reason ?? "no reason given") : null) },
  failed: { one: "failed to answer", many: "failed to answer", detail: (o) => (o.kind === "failed" ? (o.error ?? "unknown error") : null) },
};

function Segment({ group, people, onOpenThread }: { group: OutcomeGroup; people: People; onOpenThread?: () => void }) {
  const spec = SEGMENT[group.kind];
  const names = group.agents.map((a) => people.nameOf("agent", a.agentId));
  const detail = spec.detail;
  const title = detail ? group.agents.map((a, i) => `${names[i]}: ${detail(a.outcome)}`).join("\n") : (spec.hint ?? names.join(", "));
  const emojis = group.agents.flatMap((a) => (a.outcome.kind === "reacted" && a.outcome.emoji ? [a.outcome.emoji] : []));
  const content = (
    <>
      <span className="flex items-center">
        {group.agents.slice(0, 3).map((a, i) => (
          <ActorAvatar key={a.agentId} kind="agent" id={a.agentId} name={names[i]} size={18} className={i > 0 ? "-ml-1" : undefined} />
        ))}
      </span>
      {LIVE_OUTCOMES.has(group.kind) && <TypingDots />}
      <span className={cn("font-sans text-note", group.kind === "failed" ? "text-fault-ink" : "text-muted-foreground")}>
        {joinNames(names)} {names.length === 1 ? spec.one : spec.many}
        {emojis.length > 0 && <span className="ml-1">{[...new Set(emojis)].join(" ")}</span>}
      </span>
    </>
  );
  const cls = "flex h-6 items-center gap-1.5";
  return group.kind === "replied" && onOpenThread ? (
    <button type="button" data-outcome={group.kind} title={title} onClick={onOpenThread} className={cn(cls, "-mx-1 rounded-keycap px-1 transition-colors duration-150 hover:bg-foreground/[0.04]")}>
      {content}
    </button>
  ) : (
    <span data-outcome={group.kind} title={title} className={cn(cls, LIVE_OUTCOMES.has(group.kind) && "animate-fade-in")}>
      {content}
    </span>
  );
}

function DeliveryStatus({ message, deliveries, people, onOpenThread }: { message: ConversationMessage; deliveries: Delivery[]; people: People; onOpenThread?: () => void }) {
  const groups = groupOutcomes(message, deliveries);
  if (groups.length === 0) return null;
  return (
    <div role="status" aria-live="polite" data-delivery-status className="mt-1 flex flex-wrap items-center gap-x-3.5 gap-y-0.5">
      {groups.map((g) => (
        <Segment key={g.kind} group={g} people={people} onOpenThread={onOpenThread} />
      ))}
    </div>
  );
}

export interface MessageRowProps {
  message: ConversationMessage;
  people: People;
  continued?: boolean;
  replies?: ConversationMessage[];
  deliveries?: Delivery[];
  onOpenThread?: () => void;
  onReact: (emoji: string) => void;
}

export function MessageRow({ message, people, continued = false, replies = [], deliveries, onOpenThread, onReact }: MessageRowProps) {
  const name = people.nameOf(message.actorKind, message.actorId);
  const at = new Date(message.createdAt);
  return (
    <div
      data-message-id={message.id}
      className={cn(
        "group/message relative mx-2 flex gap-3 rounded-plate px-3 transition-colors duration-150 ease-out-soft hover:bg-foreground/[0.025]",
        continued ? "py-0.5" : "pb-1 pt-3",
      )}
    >
      <div className="flex w-11 shrink-0 justify-end">
        {continued ? (
          <span className="whitespace-nowrap pt-1 text-micro k-num text-muted-foreground opacity-0 transition-opacity duration-150 group-hover/message:opacity-100">
            {at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
          </span>
        ) : (
          <ActorAvatar kind={message.actorKind} id={message.actorId} name={name} size={40} />
        )}
      </div>
      <div className="min-w-0 flex-1">
        {!continued && (
          <div className="flex h-5 items-baseline gap-2">
            <span className="truncate text-body font-semibold text-foreground">{name}</span>
            <span title={at.toLocaleString()} className="font-sans text-note text-muted-foreground">
              {relativeTime(message.createdAt)}
            </span>
          </div>
        )}
        <MessageBody body={message.body} crew={people.crew} />
        <Reactions message={message} people={people} onToggle={onReact} />
        {onOpenThread && message.replyCount > 0 && <ThreadSummary count={message.replyCount} replyActors={replies} people={people} onOpen={onOpenThread} />}
        {deliveries && <DeliveryStatus message={message} deliveries={deliveries} people={people} onOpenThread={onOpenThread} />}
      </div>
      <div className="absolute -top-3 right-5 z-10 hidden group-hover/message:block group-has-[:focus-visible]/message:block">
        <MessageActions onReact={onReact} onReply={onOpenThread} />
      </div>
    </div>
  );
}

export function DaySeparator({ label }: { label: string }) {
  return (
    <div role="separator" className="sticky top-0 z-[5] flex items-center bg-surface-1 px-5 py-2 after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-3 after:bg-gradient-to-b after:from-surface-1 after:to-transparent">
      <span aria-hidden className="absolute inset-x-5 top-1/2 h-px bg-border/60" />
      <span className="k-pill k-tone-idle relative mx-auto bg-background">{label}</span>
    </div>
  );
}

export function dayLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 864e5);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}

export function continues(prev: ConversationMessage | undefined, m: ConversationMessage): boolean {
  return (
    !!prev &&
    prev.actorKind === m.actorKind &&
    prev.actorId === m.actorId &&
    prev.replyCount === 0 &&
    dayLabel(prev.createdAt) === dayLabel(m.createdAt) &&
    new Date(m.createdAt).getTime() - new Date(prev.createdAt).getTime() < 5 * 60_000
  );
}
