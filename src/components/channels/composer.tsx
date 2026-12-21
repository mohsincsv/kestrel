import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { cn } from "../../lib/utils.js";
import type { CrewMember } from "../../store/channels.js";
import { Icon } from "../ui/icon.js";
import { Tooltip } from "../ui/primitives.js";
import { ActorAvatar } from "./people.js";

// Channel composer: the chat composer's shell with the agent-mentions hook.

const MENTION_AT_CARET = /(?:^|\s)@([a-z0-9_-]*)$/i;

function useAgentMentions(crew: CrewMember[], onSubmit: (body: string) => Promise<void>) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const [body, setBody] = useState("");
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const match = caret >= 0 ? body.slice(0, caret).match(MENTION_AT_CARET) : null;
  const query = match?.[1].toLowerCase() ?? null;
  const suggestions = query === null ? [] : crew.filter((a) => `${a.id} ${a.name}`.toLowerCase().includes(query)).slice(0, 8);

  function place(next: string, at: number) {
    setBody(next);
    setCaret(at);
    setActive(0);
    requestAnimationFrame(() => {
      ta.current?.focus();
      ta.current?.setSelectionRange(at, at);
    });
  }

  function select(agent: CrewMember) {
    if (!match) return;
    const start = caret - match[0].trimStart().length;
    place(`${body.slice(0, start)}@${agent.id} ${body.slice(caret)}`, start + agent.id.length + 2);
  }

  function insertAt() {
    const el = ta.current;
    const at = el ? el.selectionStart : body.length;
    const pad = at > 0 && !/\s$/.test(body.slice(0, at)) ? " " : "";
    place(`${body.slice(0, at)}${pad}@${body.slice(at)}`, at + pad.length + 1);
  }

  async function submit() {
    const value = body.trim();
    if (!value || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await onSubmit(value);
      setBody((b) => (b.trim() === value ? "" : b));
      setCaret(0);
    } catch (err) {
      setError(`Your message was not sent. ${err instanceof Error ? err.message : "Try again."}`);
    } finally {
      setSubmitting(false);
      requestAnimationFrame(() => ta.current?.focus());
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (suggestions.length > 0 && ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) {
      e.preventDefault();
      if (e.key === "Escape") setCaret(-1);
      else if (e.key === "Enter" || e.key === "Tab") select(suggestions[active] ?? suggestions[0]);
      else setActive((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + suggestions.length) % suggestions.length);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  }

  return { ta, body, setBody, setCaret, suggestions, active, select, insertAt, submit, onKeyDown, submitting, error, setError };
}

export function ChannelComposer({ crew, placeholder, autoFocusKey, onSubmit }: { crew: CrewMember[]; placeholder: string; autoFocusKey?: string; onSubmit: (body: string) => Promise<void> }) {
  const m = useAgentMentions(crew, onSubmit);
  const { ta } = m;

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 192)}px`;
    el.style.overflowY = el.scrollHeight > 192 ? "auto" : "hidden";
  }, [m.body, ta]);
  useLayoutEffect(() => {
    ta.current?.focus();
  }, [autoFocusKey, ta]);

  const canSend = m.body.trim().length > 0 && !m.submitting;

  return (
    <div className="relative">
      {m.suggestions.length > 0 && (
        <div role="listbox" aria-label="Address a crew member" className="k-overlay absolute bottom-full left-0 z-40 mb-1.5 max-h-72 w-72 animate-rise-in overflow-y-auto rounded-overlay p-1.5">
          {m.suggestions.map((a, i) => (
            <button
              key={a.id}
              type="button"
              role="option"
              aria-selected={i === m.active}
              onMouseDown={(e) => {
                e.preventDefault();
                m.select(a);
              }}
              className={cn(
                "flex h-10 w-full items-center gap-2.5 rounded-keycap px-2.5 text-left text-foreground/80 transition-colors duration-150",
                i === m.active ? "bg-background text-foreground" : "hover:bg-background hover:text-foreground",
              )}
            >
              <ActorAvatar kind="agent" id={a.id} name={a.name} size={20} />
              <span className="min-w-0">
                <span className="block truncate text-body">{a.name}</span>
                <span className="block truncate text-note text-muted-foreground">@{a.id}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="k-hairline flex flex-col rounded-overlay p-1">
        <div className="k-plate relative flex flex-col rounded-overlay focus-within:border-border-strong focus-within:ring-4 focus-within:ring-ring/10">
          <textarea
            ref={ta}
            rows={1}
            value={m.body}
            placeholder={placeholder}
            aria-label={placeholder}
            disabled={m.submitting}
            onChange={(e) => {
              m.setBody(e.target.value);
              m.setCaret(e.target.selectionStart);
              m.setError("");
            }}
            onSelect={(e) => m.setCaret(e.currentTarget.selectionStart)}
            onKeyDown={m.onKeyDown}
            className="relative block w-full resize-none bg-transparent px-4 py-3 text-lead leading-[22px] text-foreground outline-none placeholder:text-foreground/40 disabled:opacity-50"
          />
          <div className="flex min-h-11 items-center gap-1 border-t border-(--hairline-faint) px-3">
            <Tooltip content="Address a crew member" side="top">
              <button
                type="button"
                aria-label="Address a crew member"
                disabled={m.submitting}
                onMouseDown={(e) => e.preventDefault()}
                onClick={m.insertAt}
                className="inline-flex size-8 items-center justify-center rounded-keycap text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.05] hover:text-foreground disabled:opacity-45"
              >
                <Icon name="at-sign" size={16} />
              </button>
            </Tooltip>
            <Tooltip content="↵ to send · ⇧↵ new line · @ to mention an agent" side="top">
              <button
                type="button"
                aria-label="Send message"
                disabled={!canSend}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void m.submit()}
                className="ml-auto inline-flex size-8 shrink-0 items-center justify-center rounded-full k-plate-accent transition-[transform,opacity,filter] duration-150 ease-out-soft hover:scale-105 active:scale-95 disabled:pointer-events-none disabled:opacity-35 [&_svg]:size-4"
              >
                <Icon name="arrow-up" weight="bold" />
              </button>
            </Tooltip>
          </div>
        </div>
      </div>
      {m.error && (
        <p role="alert" className="mt-2 break-words text-body text-fault-ink">
          {m.error}
        </p>
      )}
    </div>
  );
}
