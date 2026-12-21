import { Popover } from "radix-ui";
import { Fragment, type KeyboardEvent, useId, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/utils.js";

export interface ComboOption {
  value: string;
  /** Shown beside the value, and searched with it. */
  label?: string;
  group?: string;
}

/**
 * A text field with a list of matches under it. The typed text is the value, so anything the list lacks can still be
 * entered; the list only narrows as you type. OpenRouter alone offers hundreds of models, hence the cap and the search.
 */
export function Combobox({
  id,
  value,
  onChange,
  options,
  className,
  action,
  limit = 60,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  options: ComboOption[];
  className?: string;
  /** A last row that does something other than pick a listed value. */
  action?: { label: string; run: () => void };
  limit?: number;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? options.filter((o) => o.value.toLowerCase().includes(q) || o.label?.toLowerCase().includes(q)) : options;
  }, [options, query]);
  const shown = matches.slice(0, limit);
  const rows = shown.length + (action ? 1 : 0);
  const visible = open && rows > 0;

  const close = () => {
    setOpen(false);
    setQuery("");
  };
  const choose = (i: number) => {
    if (i < shown.length) onChange(shown[i].value);
    else action?.run();
    close();
  };
  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) return setOpen(true);
      setActive((a) => (rows ? (a + (e.key === "ArrowDown" ? 1 : rows - 1)) % rows : 0));
    } else if (e.key === "Enter" && visible) {
      e.preventDefault();
      choose(Math.min(active, rows - 1));
    } else if (e.key === "Escape" && visible) {
      e.preventDefault();
      close();
    }
  }

  return (
    <Popover.Root open={visible} onOpenChange={(next) => !next && close()}>
      <Popover.Anchor asChild>
        <input
          ref={input}
          id={id}
          role="combobox"
          aria-expanded={visible}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={visible ? `${listId}-${active}` : undefined}
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
            setQuery(e.target.value);
            setActive(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={close}
          onKeyDown={onKeyDown}
          spellCheck={false}
          autoComplete="off"
          className={className}
        />
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={6}
          collisionPadding={12}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => e.target === input.current && e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          className="k-overlay z-50 max-h-[min(320px,var(--radix-popover-content-available-height))] w-(--radix-popover-trigger-width) min-w-[240px] overflow-y-auto rounded-plate p-1.5 animate-rise-in outline-none"
        >
          <div role="listbox" id={listId}>
            {shown.map((o, i) => (
              <Fragment key={`${o.group ?? ""}/${o.value}`}>
                {o.group && o.group !== shown[i - 1]?.group && <div className="px-2.5 pb-1 pt-2 text-micro font-medium text-muted-foreground first:pt-1">{o.group}</div>}
                <div
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => choose(i)}
                  className={cn("flex cursor-pointer items-baseline gap-2.5 rounded-keycap px-2.5 py-1.5 text-body", i === active && "bg-foreground/[0.05]")}
                >
                  <span className="min-w-0 truncate font-mono text-note text-foreground">{o.value}</span>
                  {o.label && <span className="ml-auto min-w-0 shrink truncate text-note text-muted-foreground">{o.label}</span>}
                </div>
              </Fragment>
            ))}
            {matches.length > shown.length && (
              <div className="px-2.5 py-1.5 text-note text-muted-foreground">{matches.length - shown.length} more. Keep typing to narrow the list.</div>
            )}
            {action && (
              <div
                id={`${listId}-${shown.length}`}
                role="option"
                aria-selected={active === shown.length}
                onMouseEnter={() => setActive(shown.length)}
                onClick={() => choose(shown.length)}
                className={cn("mt-1 flex cursor-pointer items-center rounded-keycap border-t border-(--hairline) px-2.5 py-1.5 text-body text-foreground/80", active === shown.length && "bg-foreground/[0.05]")}
              >
                {action.label}
              </div>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
