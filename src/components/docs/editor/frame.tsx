import { Dialog as RDialog } from "radix-ui";
import { PlateElement, type PlateElementProps, useEditorRef, useReadOnly, useSelected } from "platejs/react";
import { createContext, type KeyboardEvent, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { DATA_BLOCKS, type DataBlockType, dataFenceText } from "../../../../shared/doc-blocks.js";
import { cn } from "../../../lib/utils.js";
import { Icon } from "../../ui/icon.js";
import { Tooltip } from "../../ui/primitives.js";

// The frame every data block sits in, and the pieces they share: a figure with
// a caption row (icon, label, meta, hover actions), the block's data held locally and written back to the node a moment
// after the last change, a JSON panel that applies on blur or Mod+Enter, and a large dialog for "Expand".

/** Which document the editor shows, for blocks that read files beside it (a chart's `data.url`). */
export const DocContext = createContext<{ workspaceId: string; path: string } | null>(null);
export const useDocContext = () => useContext(DocContext);

const WRITE_DELAY_MS = 300;

/**
 * The block's data: the node's `data` when it passes the block's check, else the block's starting value. Changes show
 * at once and reach the node (and so the room and the file) 300 ms after the last one; a remote change replaces the
 * local value unless it is the one this block just wrote.
 */
export function useBlockData<T>(element: PlateElementProps["element"], type: DataBlockType): [T, (next: T | ((prev: T) => T)) => void, boolean] {
  const editor = useEditorRef();
  const readOnly = useReadOnly();
  const spec = DATA_BLOCKS[type];
  const valid = element.data !== undefined && !spec.validate(element.data) ? (element.data as T) : undefined;
  const [value, setValue] = useState<T>(() => valid ?? (spec.initial() as T));
  const written = useRef(valid);
  const pending = useRef<T | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef(element);
  latest.current = element;

  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    const next = pending.current;
    pending.current = null;
    if (next === null) return;
    const at = editor.api.findPath(latest.current);
    if (!at) return;
    written.current = structuredClone(next);
    editor.tf.setNodes({ data: written.current }, { at });
  }, [editor]);

  useEffect(() => {
    if (valid === undefined || valid === written.current) return;
    written.current = valid;
    pending.current = null;
    setValue(valid);
  }, [valid]);
  useEffect(() => flush, [flush]);

  const update = useCallback(
    (next: T | ((prev: T) => T)) => {
      if (readOnly) return;
      setValue((prev) => {
        const value = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        pending.current = value;
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(flush, WRITE_DELAY_MS);
        return value;
      });
    },
    [flush, readOnly],
  );
  return [value, update, readOnly];
}

export function FrameButton({ icon, label, onClick, active, text, className }: { icon: string; label: string; onClick: () => void; active?: boolean; text?: string; className?: string }) {
  return (
    <Tooltip content={label}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={active}
        onClick={onClick}
        className={cn(
          "flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-keycap text-muted-foreground transition-[background-color,color] duration-150 ease-out-soft hover:bg-foreground/[0.05] hover:text-foreground [&_svg]:size-[15px]",
          text ? "px-2 text-note font-medium" : "w-7",
          active && "bg-foreground/[0.06] text-foreground",
          className,
        )}
      >
        <Icon name={icon} />
        {text}
      </button>
    </Tooltip>
  );
}

function CopyButton({ text, label }: { text: () => string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    void navigator.clipboard?.writeText(text()).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  return <FrameButton icon={copied ? "check" : "copy"} label={copied ? "Copied" : label} onClick={copy} />;
}

const Divider = () => <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border/70" />;

export interface FrameProps {
  element: PlateElementProps["element"];
  label: string;
  icon: string;
  meta?: ReactNode;
  actions?: ReactNode;
  copyText?: () => string;
  copyLabel?: string;
  onDownload?: () => void;
  downloadLabel?: string;
  onExpand?: () => void;
  children: ReactNode;
}

/** The block frame: figure, caption row with hover actions (copy, download, expand, delete), then the body. */
export function BlockFrame({ element, label, icon, meta, actions, copyText, copyLabel = "Copy", onDownload, downloadLabel = "Download", onExpand, children }: FrameProps) {
  const editor = useEditorRef();
  const selected = useSelected();
  const readOnly = useReadOnly();
  const remove = () => {
    const at = editor.api.findPath(element);
    if (at) editor.tf.removeNodes({ at });
  };
  const tail = copyText || onDownload || onExpand || !readOnly;
  return (
    <figure
      contentEditable={false}
      aria-label={label}
      data-selected={selected || undefined}
      data-block={element.type}
      className="group/block relative my-3 min-w-0 overflow-hidden rounded-overlay k-wash outline-2 outline-offset-2 outline-transparent transition-[outline-color,box-shadow,border-color] duration-150 ease-out-soft data-[selected]:outline-ring/60"
    >
      <figcaption className="flex h-9 min-w-0 items-center gap-2 border-b border-border pr-1.5 pl-3">
        <span aria-hidden className="flex shrink-0 text-muted-foreground [&_svg]:size-[15px]">
          <Icon name={icon} />
        </span>
        <span className="min-w-0 flex-1 truncate text-body font-medium text-foreground/80">{label}</span>
        {meta && <span className="hidden shrink-0 truncate text-note k-num text-foreground/40 sm:block">{meta}</span>}
        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-out-soft group-focus-within/block:opacity-100 group-hover/block:opacity-100 group-data-[selected]/block:opacity-100">
          {actions}
          {actions && tail && <Divider />}
          {copyText && <CopyButton text={copyText} label={copyLabel} />}
          {onDownload && <FrameButton icon="download" label={downloadLabel} onClick={onDownload} />}
          {onExpand && <FrameButton icon="maximize-2" label="Expand" onClick={onExpand} />}
          {!readOnly && <FrameButton icon="trash-2" label="Delete block" onClick={remove} className="hover:text-fault-ink" />}
        </div>
      </figcaption>
      {children}
    </figure>
  );
}

/** A data block's Plate element: the frame inside, the void's hidden children after it. */
export function BlockElement({ props, children }: { props: PlateElementProps; children: ReactNode }) {
  return (
    <PlateElement {...props}>
      {children}
      {props.children}
    </PlateElement>
  );
}

/** The block's data as JSON. Edits apply when focus leaves the panel or on Mod+Enter, and only if the block's check passes. */
export function JsonPanel<T>({ value, onApply, type, readOnly }: { value: T; onApply: (next: T) => void; type: DataBlockType; readOnly: boolean }) {
  const text = useMemo(() => dataFenceText(value), [value]);
  const [draft, setDraft] = useState(text);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setDraft(text), [text]);
  const apply = () => {
    if (readOnly || draft === text) return;
    try {
      const next = JSON.parse(draft) as T;
      const problem = DATA_BLOCKS[type].validate(next);
      setError(problem);
      if (!problem) onApply(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid JSON");
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    e.stopPropagation();
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      apply();
    }
  };
  return (
    <div className="border-t border-border/60" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && apply()}>
      <textarea
        value={draft}
        readOnly={readOnly}
        aria-label="Block data as JSON"
        spellCheck={false}
        rows={Math.min(16, Math.max(6, draft.split("\n").length))}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        className="block max-h-80 w-full resize-none overflow-auto bg-surface-2/70 px-4 py-3 font-mono text-note leading-6 text-foreground/90 outline-none"
      />
      <div className={cn("flex min-h-9 items-center gap-2 border-t border-border/60 px-3.5 py-1.5 text-note", error ? "text-frontier-ink" : "text-muted-foreground")}>
        <span className="min-w-0 flex-1 break-words">{error ?? (readOnly ? "Read only" : draft === text ? "Applies when focus leaves" : "Unsaved changes")}</span>
        {!readOnly && <span className="shrink-0 text-muted-foreground">⌘↵ apply</span>}
      </div>
    </div>
  );
}

/** "Expand": the block at full size in a dialog. */
export function ExpandDialog({ open, onOpenChange, label, icon, children }: { open: boolean; onOpenChange: (open: boolean) => void; label: string; icon: string; children: ReactNode }) {
  return (
    <RDialog.Root open={open} onOpenChange={onOpenChange}>
      <RDialog.Portal>
        <RDialog.Overlay className="fixed inset-0 z-50 animate-fade-in bg-black/25 backdrop-blur-[2px]" />
        <RDialog.Content
          aria-describedby={undefined}
          className="fixed left-1/2 top-1/2 z-50 flex h-[min(820px,calc(100vh-4rem))] w-[min(1240px,calc(100vw-4rem))] -translate-x-1/2 -translate-y-1/2 animate-rise-in flex-col overflow-hidden rounded-overlay border border-border bg-surface-1 shadow-elev-3 outline-none"
        >
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border/60 pr-2 pl-4">
            <span aria-hidden className="flex text-muted-foreground [&_svg]:size-4">
              <Icon name={icon} />
            </span>
            <RDialog.Title className="min-w-0 flex-1 truncate text-lead font-medium text-foreground">{label}</RDialog.Title>
            <RDialog.Close className="flex size-8 items-center justify-center rounded-keycap text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.06] hover:text-foreground" aria-label="Close">
              <Icon name="x" className="size-4" />
            </RDialog.Close>
          </div>
          <div className="min-h-0 flex-1">{children}</div>
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}

/** A failure inside a block, with a way to try again. */
export function BlockError({ title, detail, onRetry }: { title: string; detail?: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex items-start gap-3 px-4 py-4">
      <Icon name="circle-alert" className="mt-0.5 size-4 shrink-0 text-frontier-ink" />
      <div className="min-w-0 flex-1">
        <p className="text-body font-medium text-foreground">{title}</p>
        {detail && <p className="mt-0.5 break-words text-note text-muted-foreground">{detail}</p>}
      </div>
      {onRetry && (
        <button type="button" onClick={onRetry} className="h-7 shrink-0 rounded-keycap px-2 text-note font-medium text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground">
          Try again
        </button>
      )}
    </div>
  );
}

/** A shimmering placeholder while a block's library loads. */
export function BlockLoading({ height }: { height: number }) {
  return (
    <div className="p-3" style={{ height }}>
      <div className="size-full animate-pulse rounded-plate bg-foreground/[0.03]" />
    </div>
  );
}
