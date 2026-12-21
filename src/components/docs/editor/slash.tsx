import { insertCallout } from "@platejs/callout";
import { insertCodeBlock, toggleCodeBlock } from "@platejs/code-block";
import { useComboboxInput, useHTMLInputCursorState } from "@platejs/combobox/react";
import { toggleList } from "@platejs/list";
import { insertEquation, insertInlineEquation } from "@platejs/math";
import { insertTable } from "@platejs/table";
import { KEYS, type SlateEditor } from "platejs";
import { PlateElement, type PlateElementProps, useEditorRef } from "platejs/react";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";
import { cn } from "../../../lib/utils.js";
import { Icon } from "../../ui/icon.js";
import { DATA_BLOCKS, type DataBlockType } from "../../../../shared/doc-blocks.js";
import { CODE_DRAWING } from "./blocks.js";
import { turnInto } from "./toolbar.js";

// The slash menu: `/` at the start of a line or after a space opens it, typing
// filters it, arrows move, Enter or a click inserts the block, Escape puts the typed text back.

/** This tab's id. The slash input node syncs to collaborators, so only the tab that typed `/` shows the menu. */
export const LOCAL_SLASH_OWNER = Math.random().toString(36).slice(2);

interface Item {
  label: string;
  description: string;
  icon: string;
  keywords?: string[];
  shortcut?: string;
  run(editor: SlateEditor): void;
}

/** Inserts a block after the current one, replacing the current block when it is an empty paragraph. */
function insertBlock(editor: SlateEditor, nodes: Record<string, unknown> | Array<Record<string, unknown>>) {
  const entry = editor.api.block();
  const replace = entry && entry[0].type === KEYS.p && !entry[0].listStyleType && editor.api.isEmpty(entry[0]);
  editor.tf.withoutNormalizing(() => {
    editor.tf.insertNodes(nodes as never, { nextBlock: true, select: true });
    if (replace) editor.tf.removeNodes({ at: entry[1] });
  });
}

/** A data block with its starting value (shared/doc-blocks.ts), then an empty line to keep typing in. */
function insertData(editor: SlateEditor, type: DataBlockType) {
  insertBlock(editor, [{ type, data: DATA_BLOCKS[type].initial(), children: [{ text: "" }] }, { type: KEYS.p, children: [{ text: "" }] }]);
}

function setBlock(editor: SlateEditor, type: string) {
  editor.tf.unsetNodes(["listStyleType", "indent", "checked"]);
  editor.tf.setNodes({ type });
}

const GROUPS: Array<{ group: string; items: Item[] }> = [
  {
    group: "Basic blocks",
    items: [
      { label: "Text", description: "Plain writing.", icon: "pilcrow", keywords: ["paragraph"], run: (e) => setBlock(e, KEYS.p) },
      { label: "Heading 1", description: "Large section heading.", icon: "heading-1", keywords: ["title", "h1"], shortcut: "#", run: (e) => setBlock(e, KEYS.h1) },
      { label: "Heading 2", description: "Medium section heading.", icon: "heading-2", keywords: ["subtitle", "h2"], shortcut: "##", run: (e) => setBlock(e, KEYS.h2) },
      { label: "Heading 3", description: "Small section heading.", icon: "heading-3", keywords: ["subtitle", "h3"], shortcut: "###", run: (e) => setBlock(e, KEYS.h3) },
      { label: "Bulleted list", description: "A simple bulleted list.", icon: "list", keywords: ["unordered", "ul", "-"], shortcut: "-", run: (e) => toggleList(e, { listStyleType: KEYS.ul }) },
      { label: "Numbered list", description: "A list numbered in order.", icon: "list-ordered", keywords: ["ordered", "ol", "1"], shortcut: "1.", run: (e) => toggleList(e, { listStyleType: KEYS.ol }) },
      { label: "To-do list", description: "Track tasks with checkboxes.", icon: "list-todo", keywords: ["checklist", "task", "checkbox", "[]"], run: (e) => toggleList(e, { listStyleType: KEYS.listTodo }) },
      { label: "Toggle", description: "Hide content under a caret.", icon: "chevron-right", keywords: ["collapsible", "expandable"], run: (e) => turnInto(e, KEYS.toggle) },
      {
        label: "Code block",
        description: "Code with syntax highlighting.",
        icon: "square-code",
        keywords: ["```"],
        shortcut: "```",
        run: (e) => (e.api.isEmpty(e.api.block()?.[0]) ? toggleCodeBlock(e) : insertCodeBlock(e, { select: true })),
      },
      { label: "Table", description: "Rows and columns of text.", icon: "table", run: (e) => insertTable(e, { rowCount: 3, colCount: 3, header: true }, { select: true }) },
      { label: "Quote", description: "Set a passage apart.", icon: "quote", keywords: ["citation", "blockquote", ">"], run: (e) => e.tf.toggleBlock(KEYS.blockquote, { wrap: true }) },
      { label: "Callout", description: "A tinted note with an icon.", icon: "lightbulb", keywords: ["note"], run: (e) => insertCallout(e, { icon: "💡", select: true }) },
      {
        label: "Divider",
        description: "A quiet line between sections.",
        icon: "minus",
        keywords: ["separator", "hr", "---"],
        run: (e) => insertBlock(e, [{ type: KEYS.hr, children: [{ text: "" }] }, { type: KEYS.p, children: [{ text: "" }] }]),
      },
    ],
  },
  {
    group: "Advanced blocks",
    items: [
      { label: "Contents", description: "Links to every heading.", icon: "list", keywords: ["toc", "table of contents"], run: (e) => insertBlock(e, { type: KEYS.toc, children: [{ text: "" }] }) },
      { label: "Equation", description: "A block of TeX math.", icon: "radical", keywords: ["math", "tex", "katex"], run: (e) => insertEquation(e, { select: true }) },
    ],
  },
  {
    group: "Data & diagrams",
    items: [
      { label: "Graph", description: "Nodes and the edges between them.", icon: "share-2", keywords: ["network", "nodes", "edges", "citations", "knowledge"], run: (e) => insertData(e, "graph") },
      { label: "Chart", description: "Bar, line and other plots.", icon: "chart-column", keywords: ["plot", "vega", "bar", "line", "metrics"], run: (e) => insertData(e, "chart") },
      {
        label: "Diagram",
        description: "Mermaid, drawn as you type.",
        icon: "workflow",
        keywords: ["code-drawing", "diagram", "flowchart", "mermaid"],
        run: (e) => insertBlock(e, { type: CODE_DRAWING, data: { drawingType: "Mermaid", code: "" }, children: [{ text: "" }] }),
      },
      { label: "Drawing", description: "A freehand whiteboard.", icon: "pen-tool", keywords: ["excalidraw", "whiteboard", "sketch", "draw", "canvas"], run: (e) => insertData(e, KEYS.excalidraw as DataBlockType) },
    ],
  },
  { group: "Inline", items: [{ label: "Inline equation", description: "TeX math within a line.", icon: "sigma", keywords: ["math", "tex"], run: (e) => insertInlineEquation(e) }] },
];

const matches = (item: Item, q: string) => !q || [item.label, ...(item.keywords ?? [])].some((w) => w.toLowerCase().includes(q.toLowerCase()));

/** How well an item matches: its label starts with the query, contains it, or only a keyword does. */
const rank = (item: Item, q: string) => {
  const label = item.label.toLowerCase();
  const query = q.toLowerCase();
  return !query || label.startsWith(query) ? 0 : label.includes(query) ? 1 : 2;
};

export function SlashInputElement(props: PlateElementProps) {
  const mine = props.element.owner === LOCAL_SLASH_OWNER;
  return (
    <PlateElement {...props} as="span">
      {mine ? <SlashMenu /> : <span contentEditable={false} className="text-muted-foreground">/</span>}
      {props.children}
    </PlateElement>
  );
}

function SlashMenu() {
  const editor = useEditorRef();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const cursorState = useHTMLInputCursorState(inputRef);
  const choosing = useRef(false);
  const { props: comboProps, removeInput } = useComboboxInput({
    ref: inputRef,
    cursorState,
    cancelInputOnBlur: true,
    onCancelInput: (cause) => {
      if (!choosing.current && cause !== "backspace") editor.tf.insertText(`/${query}`);
    },
  });
  const groups = useMemo(() => GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => matches(i, query)) })).filter((g) => g.items.length), [query]);
  const flat = groups.flatMap((g) => g.items);
  /** Typing moves the highlight to the best match ("draw" lands on Drawing, not on Diagram's "code-drawing" keyword). */
  const bestIndex = (q: string) => {
    const items = GROUPS.flatMap((g) => g.items.filter((i) => matches(i, q)));
    const best = Math.min(...items.map((i) => rank(i, q)));
    return Math.max(0, items.findIndex((i) => rank(i, q) === best));
  };
  /**
   * Slate still counts itself focused while focus sits in this input, so its focus would do nothing. Clearing that
   * first lets focus wait for the operations below to flush, then focus the editable and put the caret back.
   */
  const choose = (item: Item) => {
    choosing.current = true;
    removeInput(false);
    item.run(editor);
    editor.tf.blur();
    editor.tf.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (flat.length) setActive((i) => (i + (e.key === "ArrowDown" ? 1 : flat.length - 1)) % flat.length);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const item = flat[Math.min(active, flat.length - 1)];
      if (item) choose(item);
      return;
    }
    comboProps.onKeyDown(e);
  };
  let index = -1;
  return (
    <span contentEditable={false} className="relative">
      <span className="text-foreground/50">/</span>
      <input
        ref={inputRef}
        value={query}
        aria-label="Search blocks"
        data-slash-input
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(bestIndex(e.target.value));
        }}
        onKeyDown={onKeyDown}
        onBlur={comboProps.onBlur}
        style={{ width: `${Math.max(1, query.length + 1)}ch` }}
        className="min-w-[1ch] bg-transparent text-foreground outline-none"
      />
      <span
        role="listbox"
        data-slash-menu
        className="k-overlay absolute left-0 top-full z-50 mt-1.5 block max-h-[360px] w-[320px] overflow-y-auto rounded-plate p-1 text-left animate-[editor-pop_120ms_var(--ease-out-soft)_both]"
      >
        {groups.length === 0 && <span className="block px-2.5 py-2 text-body text-muted-foreground">No matching blocks</span>}
        {groups.map((g) => (
          <span key={g.group} className="block">
            <span className="k-kicker block px-2 pb-1 pt-2">{g.group}</span>
            {g.items.map((item) => {
              index += 1;
              const on = index === active;
              const at = index;
              return (
                <span
                  key={item.label}
                  role="option"
                  aria-selected={on}
                  data-active-item={on || undefined}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActive(at)}
                  onClick={() => choose(item)}
                  className={cn("group/slash-item flex min-h-11 cursor-pointer items-center gap-3 rounded-keycap py-1 pr-2 pl-1.5", on && "bg-foreground/[0.05]")}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "inline-flex size-8 shrink-0 items-center justify-center rounded-keycap border border-border bg-surface-1 transition-colors duration-100 [&_svg]:size-4",
                      on ? "text-foreground" : "text-foreground/65",
                    )}
                  >
                    <Icon name={item.icon} />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-body leading-5 text-foreground">{item.label}</span>
                    <span className="truncate text-note leading-4 text-muted-foreground">{item.description}</span>
                  </span>
                  {item.shortcut && <span className="shrink-0 pr-1 font-mono text-micro text-muted-foreground/80">{item.shortcut}</span>}
                </span>
              );
            })}
          </span>
        ))}
      </span>
    </span>
  );
}
