import { useFloatingToolbar, useFloatingToolbarState, flip, offset } from "@platejs/floating";
import { toggleList } from "@platejs/list";
import { insertInlineEquation } from "@platejs/math";
import { unwrapLink, upsertLink } from "@platejs/link";
import { KEYS, type SlateEditor, type TElement } from "platejs";
import { createPlatePlugin, PlateElement, type PlateElementProps, PlateLeaf, type PlateLeafProps, useEditorId, useEditorRef, useEditorSelector, useEventEditorValue, useMarkToolbarButton, useMarkToolbarButtonState } from "platejs/react";
import { DropdownMenu } from "radix-ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "../../../lib/utils.js";
import { Icon } from "../../ui/icon.js";
import { Tooltip } from "../../ui/primitives.js";
import { newToggleId, openToggles } from "./structure.js";

// The floating toolbar over a text selection: Turn into, the marks, Mark as
// equation, Link, and More formatting (keyboard input, superscript, subscript). Text and background colours are not
// built yet. Groups are separated by a hairline.

const BUTTON =
  "inline-flex h-8 min-w-8 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-keycap border border-transparent px-1.5 text-body font-medium text-foreground/70 outline-none transition-[color,background-color,box-shadow,border-color,transform] duration-120 ease-out-soft hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring/40 aria-pressed:k-plate aria-pressed:text-foreground data-[state=open]:bg-foreground/[0.06] [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0";

const shortcut = (keys: string) => keys.replace("mod", /mac/i.test(navigator.platform) ? "⌘" : "Ctrl").replace("shift", "⇧").replace(/\+/g, "");

function ToolButton({ label, keys, pressed, onClick, onMouseDown, children, className }: { label: string; keys?: string; pressed?: boolean; onClick?: () => void; onMouseDown?: (e: React.MouseEvent<HTMLButtonElement>) => void; children: ReactNode; className?: string }) {
  return (
    <Tooltip content={keys ? `${label}  ${shortcut(keys)}` : label} side="top">
      <button type="button" aria-label={label} aria-pressed={pressed} onMouseDown={onMouseDown ?? ((e) => e.preventDefault())} onClick={onClick} className={cn(BUTTON, className)}>
        {children}
      </button>
    </Tooltip>
  );
}

function MarkButton({ nodeType, label, keys, icon }: { nodeType: string; label: string; keys: string; icon: string }) {
  const { props } = useMarkToolbarButton(useMarkToolbarButtonState({ nodeType }));
  return (
    <ToolButton label={label} keys={keys} pressed={props.pressed} onClick={props.onClick} onMouseDown={props.onMouseDown}>
      <Icon name={icon} weight="bold" />
    </ToolButton>
  );
}

function Group({ children }: { children: ReactNode }) {
  return (
    <div className="group/toolbar-group relative flex items-center">
      <div className="flex items-center gap-0.5">{children}</div>
      <div aria-hidden className="mx-1 h-5 w-px shrink-0 bg-border/70 group-last/toolbar-group:hidden" />
    </div>
  );
}

const BLOCK_TYPES = [
  { value: KEYS.p, label: "Text", icon: "pilcrow" },
  { value: KEYS.h1, label: "Heading 1", icon: "heading-1" },
  { value: KEYS.h2, label: "Heading 2", icon: "heading-2" },
  { value: KEYS.h3, label: "Heading 3", icon: "heading-3" },
  { value: KEYS.ul, label: "Bulleted list", icon: "list" },
  { value: KEYS.ol, label: "Numbered list", icon: "list-ordered" },
  { value: KEYS.listTodo, label: "To-do list", icon: "list-todo" },
  { value: KEYS.toggle, label: "Toggle list", icon: "chevron-right" },
  { value: KEYS.codeBlock, label: "Code", icon: "square-code" },
  { value: KEYS.blockquote, label: "Quote", icon: "quote" },
];

const LISTS: string[] = [KEYS.ul, KEYS.ol, KEYS.listTodo];

/** What the block reads as in the menu: its list style when it is a list item, else its type. */
const kindOf = (node: TElement) => (typeof node[KEYS.listType] === "string" ? (node[KEYS.listType] as string) : node.type);

/** Turns the selected blocks into `type`, dropping list styling first. */
export function turnInto(editor: SlateEditor, type: string) {
  editor.tf.withoutNormalizing(() => {
    if (type === KEYS.blockquote) return void editor.tf.toggleBlock(KEYS.blockquote, { wrap: true });
    if (LISTS.includes(type)) return void toggleList(editor, { listStyleType: type });
    if (type === KEYS.codeBlock) return void editor.tf.toggleBlock(KEYS.codeBlock);
    const made: string[] = [];
    for (const [node, at] of editor.api.blocks({ mode: "lowest" })) {
      if (node[KEYS.listType]) editor.tf.unsetNodes([KEYS.listType, KEYS.indent, "checked"], { at });
      if (node.type === type) continue;
      const id = newToggleId();
      if (type === KEYS.toggle) made.push(id);
      editor.tf.setNodes({ type, ...(type === KEYS.toggle ? { id } : {}) }, { at });
    }
    openToggles(editor, made);
  });
}

function TurnInto() {
  const editor = useEditorRef();
  const kind = useEditorSelector((e) => {
    const entry = e.api.block();
    return entry ? kindOf(entry[0]) : KEYS.p;
  }, []);
  const current = BLOCK_TYPES.find((b) => b.value === kind) ?? BLOCK_TYPES[0];
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label="Turn into" onMouseDown={(e) => e.preventDefault()} className={cn(BUTTON, "justify-between gap-1.5 pr-1.5 pl-2 [&_svg]:text-muted-foreground")}>
          <Icon name={current.icon} />
          {current.label}
          <Icon name="chevron-down" weight="bold" className="!size-3" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          sideOffset={8}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            editor.tf.focus();
          }}
          className="ignore-click-outside/toolbar k-overlay z-50 max-h-[min(440px,var(--radix-dropdown-menu-content-available-height))] w-56 overflow-y-auto rounded-plate p-1 animate-[editor-pop_120ms_var(--ease-out-soft)_both]"
        >
          <DropdownMenu.Label className="px-2.5 pb-1 pt-1.5 text-note font-medium text-muted-foreground">Turn into</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={current.value} onValueChange={(v) => turnInto(editor, v)}>
            {BLOCK_TYPES.map((b) => (
              <DropdownMenu.RadioItem
                key={b.value}
                value={b.value}
                className="relative flex h-8 cursor-pointer select-none items-center gap-2.5 rounded-keycap pr-8 pl-2.5 text-body text-foreground/85 outline-none data-[highlighted]:bg-foreground/[0.05] data-[highlighted]:text-foreground [&>svg]:size-4 [&>svg]:text-muted-foreground data-[state=checked]:[&>svg]:text-foreground"
              >
                <Icon name={b.icon} />
                {b.label}
                <DropdownMenu.ItemIndicator className="absolute right-2.5 flex size-3.5 items-center justify-center text-foreground">
                  <Icon name="check" weight="bold" className="!size-3.5" />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function LinkButton({ onOpen }: { onOpen: () => void }) {
  const inLink = useEditorSelector((e) => e.api.some({ match: { type: KEYS.link } }), []);
  return (
    <ToolButton label="Link" keys="mod+k" pressed={inLink} onClick={onOpen}>
      <Icon name="link" weight="bold" />
    </ToolButton>
  );
}

function LinkInput({ onDone }: { onDone: () => void }) {
  const editor = useEditorRef();
  const existing = editor.api.node<TElement>({ match: { type: KEYS.link } })?.[0];
  const [url, setUrl] = useState(typeof existing?.url === "string" ? existing.url : "");
  const saved = useRef(editor.selection);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const finish = (apply: boolean) => {
    if (saved.current) editor.tf.select(saved.current);
    if (apply && url.trim()) upsertLink(editor, { url: url.trim() });
    editor.tf.focus();
    onDone();
  };
  return (
    <div className="flex items-center gap-1 px-1">
      <input
        ref={ref}
        value={url}
        aria-label="Link address"
        placeholder="Paste or type a link"
        onChange={(e) => setUrl(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            e.preventDefault();
            finish(true);
          } else if (e.key === "Escape") finish(false);
        }}
        className="h-8 w-60 rounded-keycap bg-transparent px-2 text-body text-foreground outline-none placeholder:text-muted-foreground"
      />
      {existing && (
        <ToolButton
          label="Remove link"
          onClick={() => {
            if (saved.current) editor.tf.select(saved.current);
            unwrapLink(editor);
            editor.tf.focus();
            onDone();
          }}
        >
          <Icon name="x" weight="bold" />
        </ToolButton>
      )}
    </div>
  );
}

function MoreFormatting() {
  const editor = useEditorRef();
  const item = "flex h-8 cursor-pointer select-none items-center gap-2.5 rounded-keycap px-2.5 text-body text-foreground/85 outline-none data-[highlighted]:bg-foreground/[0.05] data-[highlighted]:text-foreground [&_svg]:size-4 [&_svg]:text-muted-foreground";
  const hint = "ml-auto pl-3 text-micro k-num text-muted-foreground";
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label="More formatting" onMouseDown={(e) => e.preventDefault()} className={BUTTON}>
          <Icon name="ellipsis" weight="bold" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="start" sideOffset={8} className="ignore-click-outside/toolbar k-overlay z-50 min-w-[220px] rounded-plate p-1 animate-[editor-pop_120ms_var(--ease-out-soft)_both]">
          <DropdownMenu.Item className={item} onSelect={() => (editor.tf.toggleMark(KEYS.kbd), editor.tf.collapse({ edge: "end" }), editor.tf.focus())}>
            <Icon name="keyboard" />
            Keyboard input
          </DropdownMenu.Item>
          <DropdownMenu.Item className={item} onSelect={() => (editor.tf.toggleMark(KEYS.sup, { remove: KEYS.sub }), editor.tf.focus())}>
            <Icon name="superscript" />
            Superscript<span className={hint}>{shortcut("mod+.")}</span>
          </DropdownMenu.Item>
          <DropdownMenu.Item className={item} onSelect={() => (editor.tf.toggleMark(KEYS.sub, { remove: KEYS.sup }), editor.tf.focus())}>
            <Icon name="subscript" />
            Subscript<span className={hint}>{shortcut("mod+,")}</span>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function FloatingToolbar() {
  const editor = useEditorRef();
  const editorId = useEditorId();
  const focusedEditorId = useEventEditorValue("focus");
  const [linking, setLinking] = useState(false);
  const inCode = useEditorSelector((e) => e.api.some({ match: { type: KEYS.codeBlock } }), []);
  const state = useFloatingToolbarState({
    editorId,
    focusedEditorId,
    hideToolbar: inCode,
    floatingOptions: { middleware: [offset(10), flip({ fallbackPlacements: ["top-start", "top-end", "bottom-start", "bottom-end"], padding: 12 })], placement: "top" },
  });
  const { clickOutsideRef, hidden, props, ref } = useFloatingToolbar(state);
  useEffect(() => {
    if (hidden) setLinking(false);
  }, [hidden]);
  if (hidden) return null;
  return (
    <div ref={clickOutsideRef}>
      <div
        ref={ref}
        {...props}
        role="toolbar"
        aria-label="Formatting"
        data-doc-toolbar
        className="k-overlay scrollbar-hide absolute z-50 flex max-w-[80vw] origin-bottom items-center gap-0 overflow-x-auto whitespace-nowrap rounded-plate p-1 animate-[editor-pop_120ms_var(--ease-out-soft)_both] print:hidden"
      >
        {linking ? (
          <LinkInput onDone={() => setLinking(false)} />
        ) : (
          <>
            <Group>
              <TurnInto />
            </Group>
            <Group>
              <MarkButton nodeType={KEYS.bold} label="Bold" keys="mod+b" icon="bold" />
              <MarkButton nodeType={KEYS.italic} label="Italic" keys="mod+i" icon="italic" />
              <MarkButton nodeType={KEYS.underline} label="Underline" keys="mod+u" icon="underline" />
              <MarkButton nodeType={KEYS.strikethrough} label="Strikethrough" keys="mod+shift+x" icon="strikethrough" />
              <MarkButton nodeType={KEYS.code} label="Inline code" keys="mod+e" icon="code" />
              <ToolButton label="Make inline equation" onClick={() => insertInlineEquation(editor, editor.api.string(editor.selection))}>
                <Icon name="radical" weight="bold" />
              </ToolButton>
            </Group>
            <Group>
              <LinkButton onOpen={() => setLinking(true)} />
            </Group>
            <Group>
              <MoreFormatting />
            </Group>
          </>
        )}
      </div>
    </div>
  );
}

export const FloatingToolbarPlugin = createPlatePlugin({ key: "floating-toolbar", render: { afterEditable: () => <FloatingToolbar /> } });

export function LinkElement(props: PlateElementProps) {
  const url = typeof props.element.url === "string" ? props.element.url : "";
  return (
    <PlateElement
      {...props}
      as="a"
      attributes={{ ...props.attributes, href: url, title: url, onMouseDown: (e: React.MouseEvent) => (e.metaKey || e.ctrlKey) && window.open(url, "_blank", "noopener") } as never}
      className="cursor-text font-medium text-foreground underline decoration-foreground/30 decoration-1 underline-offset-[3px] transition-[text-decoration-color] duration-150 hover:decoration-foreground/60"
    />
  );
}

export function KbdLeaf(props: PlateLeafProps) {
  return <PlateLeaf {...props} as="kbd" className="k-plate inline-flex h-5 min-w-5 items-center justify-center rounded-chip px-1 font-sans text-micro font-medium text-foreground/80" />;
}
