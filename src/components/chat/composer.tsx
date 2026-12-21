import { type ClipboardEvent, forwardRef, type KeyboardEvent, type ReactNode, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatEngineId, EffortLevel, FileTreeNode, MessageAttachment, ModelTier, PermissionMode } from "../../../shared/types.js";
import { api } from "../../lib/api.js";
import { cn } from "../../lib/utils.js";
import { tierInfo, useModels } from "../../store/models.js";
import { ComposerIconButton } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { AttachmentStrip, useAttachments } from "./attachments.js";
import { EnvironmentPicker, ModeAndAutonomy, ModelPicker } from "./composer-pickers.js";

// Composer : one tray holding the status slot (goal and plan),
// attachments, the textarea, a row of tools with the send button, and a footer row (Crew control, Swarm control); the pickers
// sit under it.

function flattenTree(nodes: FileTreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    out.push(n.kind === "dir" ? `${n.path}/` : n.path);
    if (n.children) flattenTree(n.children, out);
  }
  return out;
}

/** `@file` popover: last `@` before the caret not preceded by a word char. */
function useMention(workspaceId: string | null, text: string, caret: number) {
  const [files, setFiles] = useState<string[] | null>(null);
  const match = useMemo(() => {
    const before = text.slice(0, caret);
    const m = /(^|[^\w])@([^\s@]*)$/.exec(before);
    return m ? { query: m[2], start: before.length - m[2].length - 1 } : null;
  }, [text, caret]);
  useEffect(() => {
    if (!match || files || !workspaceId) return;
    void api
      .getWorkspaceTree(workspaceId)
      .then(({ tree }) => setFiles(flattenTree(tree)))
      .catch(() => setFiles([]));
  }, [match, files, workspaceId]);
  const results = useMemo(() => {
    if (!match || !files) return [];
    const q = match.query.toLowerCase();
    return files.filter((f) => f.toLowerCase().includes(q)).slice(0, 12);
  }, [match, files]);
  return { match, results, indexing: Boolean(match) && files === null };
}

export interface ComposerSettings {
  modelTier?: ModelTier;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
  engine?: ChatEngineId;
}

export interface ComposerProps {
  workspaceId: string | null;
  workspaceName: string | null;
  engine: ChatEngineId;
  running: boolean;
  agentName: string;
  modelTier: ModelTier;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  /** The last permission mode other than plan, which Act goes back to. */
  autonomy: PermissionMode;
  contextWindow: number | null;
  queued: string[];
  lastUserText: string | null;
  onSend: (text: string, attachments: MessageAttachment[]) => void;
  onQueue: (text: string) => void;
  onRecallQueued: () => string | null;
  onStop: () => void;
  onSettings: (p: ComposerSettings) => void;
  /** Only before the chat's first message, while it is not running, can its engine change. */
  canSwitchEngine: boolean;
  autoFocusKey?: string;
  /** The status slot at the top of the tray (the goal and plan rows). */
  status?: ReactNode;
  /** Buttons at the start of the toolbar row (the swarm graph toggle). */
  tools?: ReactNode;
  /** The footer row's left (Crew control) and right (Swarm control). */
  footer?: ReactNode;
  footerEnd?: ReactNode;
}

/** The chat page drops files here (the page-wide drop overlay). */
export interface ComposerHandle {
  attach(files: File[]): void;
}

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(props, ref) {
  const { running, agentName, engine } = props;
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [stopping, setStopping] = useState(false);
  const [sel, setSel] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const lastWidth = useRef(0);
  const mention = useMention(props.workspaceId, text, caret);
  const files = useAttachments(props.workspaceId);
  const tier = useModels((s) => tierInfo(s.view, props.modelTier));
  useImperativeHandle(ref, () => ({ attach: files.attach }), [files.attach]);

  useEffect(() => {
    if (!running) setStopping(false);
  }, [running]);
  useEffect(() => {
    ta.current?.focus();
  }, [props.autoFocusKey]);
  useEffect(() => setSel(0), [mention.match?.query]);

  const autosize = useCallback(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    const h = el.scrollHeight;
    el.style.height = `${Math.min(h, 195)}px`;
    el.style.overflowY = h > 195 ? "auto" : "hidden";
  }, []);
  useLayoutEffect(autosize, [text, autosize]);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== lastWidth.current) {
        lastWidth.current = el.clientWidth;
        autosize();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [autosize]);

  const hasFiles = files.files.length > 0;
  const blocked = stopping ? "Stopping" : files.uploading ? "Waiting for attachments to upload" : running && hasFiles ? `Attachments go with a message once ${agentName} finishes` : null;
  const canSend = !blocked && (text.trim().length > 0 || files.ready.length > 0);
  const hasImage = files.files.some((f) => f.image);
  const notice = !hasImage
    ? null
    : engine === "claude-code"
      ? "Claude Code opens the picture from the workspace with its own Read tool."
      : tier && !tier.images
        ? `${tier.name} doesn't take images, so ${agentName} gets the picture as a file in the workspace, not as an image.`
        : null;

  function submit() {
    const value = text.trim();
    if (!canSend) return;
    if (running) props.onQueue(value);
    else {
      props.onSend(value, files.ready);
      files.clear();
    }
    setText("");
  }

  function insertMention(path: string) {
    if (!mention.match) return;
    const before = text.slice(0, mention.match.start);
    const after = text.slice(caret);
    const next = `${before}@${path} ${after}`;
    setText(next);
    const pos = before.length + path.length + 2;
    requestAnimationFrame(() => {
      ta.current?.setSelectionRange(pos, pos);
      setCaret(pos);
    });
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = [...e.clipboardData.files];
    if (!pasted.length) return;
    e.preventDefault();
    files.attach(pasted);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (mention.match && mention.results.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSel((s) => (s + 1) % mention.results.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSel((s) => (s - 1 + mention.results.length) % mention.results.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        insertMention(mention.results[sel]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setCaret(-1);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.repeat) {
      e.preventDefault();
      submit();
      return;
    }
    if (e.key === "ArrowUp" && !e.shiftKey && !text) {
      const recalled = props.onRecallQueued() ?? props.lastUserText;
      if (recalled) {
        e.preventDefault();
        setText(recalled);
        requestAnimationFrame(() => {
          const el = ta.current;
          if (el) el.setSelectionRange(el.value.length, el.value.length);
        });
      }
    }
  }

  const placeholder = stopping
    ? `Stopping ${agentName}…`
    : running
      ? `Queue a follow-up for ${agentName}…`
      : `Point ${agentName} at a goal, an experiment, or a question…`;

  return (
    <div className="k-hairline flex flex-col rounded-overlay p-1" data-composer>
      <div className="k-plate relative flex flex-col rounded-overlay focus-within:border-border-strong focus-within:ring-4 focus-within:ring-ring/10">
        {props.status}
        <div className="relative shrink-0">
          {mention.match && (mention.results.length > 0 || mention.indexing) && (
            <div className="k-overlay absolute bottom-full left-0 right-0 z-50 mx-2 mb-2 max-h-[280px] animate-rise-in overflow-y-auto rounded-overlay p-1.5">
              <div className="px-2.5 pb-1.5 pt-1 text-note font-medium text-muted-foreground">
                {mention.indexing ? "Indexing files…" : `Files · ${mention.results.length} matches`}
              </div>
              {mention.results.map((f, i) => {
                const slash = f.replace(/\/$/, "").lastIndexOf("/");
                const name = f.slice(slash + 1);
                const dir = slash >= 0 ? f.slice(0, slash + 1) : "";
                return (
                  <button
                    key={f}
                    type="button"
                    data-mention-row
                    onMouseDown={(e) => {
                      e.preventDefault();
                      insertMention(f);
                    }}
                    onMouseEnter={() => setSel(i)}
                    className={cn("flex w-full items-center gap-2.5 rounded-keycap px-2.5 py-1.5 text-left transition-none", i === sel ? "bg-background" : "hover:bg-background")}
                  >
                    <Icon name={f.endsWith("/") ? "folder" : "file"} className="size-4 shrink-0 text-muted-foreground" />
                    <span className="truncate font-mono text-note text-foreground">{name}</span>
                    <span className="truncate font-mono text-micro text-foreground/40">{dir}</span>
                  </button>
                );
              })}
            </div>
          )}
          <AttachmentStrip files={files.files} onRemove={files.remove} notice={notice} />
          <div className="relative">
            <textarea
              ref={ta}
              rows={1}
              value={text}
              placeholder={placeholder}
              disabled={stopping}
              onChange={(e) => {
                setText(e.target.value);
                setCaret(e.target.selectionStart);
              }}
              onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              className="relative block w-full resize-none scroll-smooth bg-transparent px-4 py-3 text-lead leading-[22px] text-foreground outline-none placeholder:text-foreground/40"
            />
          </div>
          <div className="flex min-h-11 items-center gap-1 border-t border-(--hairline-faint) px-3" data-composer-tools>
            {props.tools}
            <ComposerIconButton aria-label="Attach files" title="Attach files" onClick={() => picker.current?.click()}>
              <Icon name="paperclip" />
            </ComposerIconButton>
            <input
              ref={picker}
              type="file"
              multiple
              className="hidden"
              data-attach-input
              onChange={(e) => {
                files.attach([...(e.target.files ?? [])]);
                e.target.value = "";
              }}
            />
            {props.queued.length > 0 && (
              <span className="flex min-w-0 items-center gap-2 pl-1 text-note">
                <span className="size-1.5 shrink-0 rounded-full bg-foreground/40" />
                <span className="shrink-0 font-medium text-foreground/50">Queued</span>
                <span className="min-w-0 truncate text-note text-muted-foreground">{props.queued.length === 1 ? props.queued[0] : `${props.queued.length} follow-ups`}</span>
                <kbd title="Up arrow in the composer pulls this back to edit" aria-label="Up arrow" className="text-foreground/40">
                  <Icon name="arrow-up" weight="bold" size={12} />
                </kbd>
              </span>
            )}
            <span className="ml-auto flex items-center gap-1.5">
              {running &&
                (stopping ? (
                  <button type="button" disabled aria-label="Stopping" className="k-keycap inline-flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground">
                    <Icon name="loader-2" size={16} className="animate-spin" />
                  </button>
                ) : (
                  <button
                    type="button"
                    title="Stop run (⌘.)"
                    aria-label="Stop run"
                    onClick={() => {
                      setStopping(true);
                      props.onStop();
                    }}
                    className="k-keycap inline-flex size-8 shrink-0 items-center justify-center rounded-full text-foreground transition-transform duration-150 ease-out-soft hover:scale-105 active:scale-95"
                  >
                    <Icon name="square" weight="fill" size={13} />
                  </button>
                ))}
              <span title={blocked ?? (running ? "Queue follow-up (⏎): sends when the current run ends" : "Send")}>
                <button
                  type="button"
                  aria-label={running ? "Queue follow-up" : "Send"}
                  disabled={!canSend}
                  onClick={submit}
                  className="ml-auto inline-flex size-8 shrink-0 items-center justify-center rounded-full k-plate-accent transition-[transform,opacity,filter] duration-150 ease-out-soft hover:scale-105 active:scale-95 disabled:pointer-events-none disabled:opacity-35 [&_svg]:size-4"
                >
                  <Icon name="arrow-up" weight="bold" />
                </button>
              </span>
            </span>
          </div>
          {(props.footer || props.footerEnd) && (
            <div className="@container/strip flex min-h-11 items-center gap-1 border-t border-(--hairline-faint) px-3 py-1.5" data-composer-footer>
              <div className="flex min-w-0 flex-1 items-center gap-1 [&>*]:min-w-0">{props.footer}</div>
              <div className="flex min-w-0 shrink-0 items-center gap-1 [&>*]:min-w-0">{props.footerEnd}</div>
            </div>
          )}
        </div>
      </div>
      <div className="@container/modes flex items-center justify-between gap-2 px-1.5 pb-0.5 pt-1" data-composer-pickers>
        <div className="flex min-w-0 items-center gap-1">
          <ModelPicker
            engine={engine}
            canSwitchEngine={props.canSwitchEngine}
            tier={props.modelTier}
            effort={props.effort}
            contextWindow={props.contextWindow}
            onChoose={(c) => {
              const { engine: picked, ...rest } = c;
              props.onSettings(picked === engine ? rest : c);
            }}
          />
          <EnvironmentPicker workspaceName={props.workspaceName} />
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <ModeAndAutonomy engine={engine} permissionMode={props.permissionMode} autonomy={props.autonomy} onChange={(permissionMode) => props.onSettings({ permissionMode })} />
        </div>
      </div>
    </div>
  );
});
