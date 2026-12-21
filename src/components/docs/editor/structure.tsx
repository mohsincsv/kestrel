import { KEYS, type SlateEditor, type TElement } from "platejs";
import { createPlatePlugin, PlateElement, type PlateElementProps, useEditorRef, useEditorSelector, usePluginOption } from "platejs/react";
import type { ReactNode } from "react";
import { cn } from "../../../lib/utils.js";
import { Icon } from "../../ui/icon.js";

// Toggles and the table of contents.
//
// A toggle is one line with a caret; the blocks after it that are indented deeper are its content, hidden while it is
// closed. On disk it is `<toggle>Line</toggle>` followed by `<indent level="1">…</indent>` paragraphs, as the editor
// writes them. Which toggles are open is this tab's own state, keyed by the toggle's id, so only toggles carry an id
// (Kestrel's editor runs with node ids off, so blocks are matched by content when a file is merged).

const indentOf = (n: TElement) => (typeof n[KEYS.indent] === "number" ? (n[KEYS.indent] as number) : 0);

export const newToggleId = () => `t_${Math.random().toString(36).slice(2, 10)}`;

/** A toggle someone just made starts open in their tab, so what they type next goes inside it. */
export function openToggles(editor: SlateEditor, ids: string[]) {
  if (!ids.length) return;
  editor.setOption(TogglePlugin, "openIds", new Set([...(editor.getOption(TogglePlugin, "openIds") as Set<string>), ...ids]));
}

let memo: { children: TElement[]; open: Set<string>; key: string } | null = null;

/** Indexes of top-level blocks inside a closed toggle, as a comma-joined key (cheap to compare in a selector). */
function hiddenKey(children: TElement[], open: Set<string>): string {
  if (memo?.children === children && memo.open === open) return memo.key;
  const hidden: number[] = [];
  let enclosing: Array<{ id: string; indent: number }> = [];
  children.forEach((block, i) => {
    const raw = indentOf(block);
    const level = block[KEYS.listType] && raw ? raw - 1 : raw;
    enclosing = enclosing.filter((t) => t.indent < level);
    if (enclosing.some((t) => !open.has(t.id))) hidden.push(i);
    if (block.type === KEYS.toggle && typeof block.id === "string") enclosing.push({ id: block.id, indent: raw });
  });
  memo = { children, open, key: hidden.join(",") };
  return memo.key;
}

const HIDDEN = { height: 0, margin: 0, overflow: "hidden", visibility: "hidden" } as const;

function Hideable({ index, children }: { index: number; children: ReactNode }) {
  const open = usePluginOption(TogglePlugin, "openIds") as Set<string>;
  const hidden = useEditorSelector((editor) => hiddenKey(editor.children as TElement[], open).split(",").includes(String(index)), [open, index]);
  return hidden ? <div style={HIDDEN}>{children}</div> : children;
}


export const TogglePlugin = createPlatePlugin({
  key: KEYS.toggle,
  node: { isElement: true },
  options: { openIds: new Set<string>() },
  render: { aboveNodes: ({ path }) => (path.length === 1 ? (props) => <Hideable index={path[0]}>{props.children}</Hideable> : undefined) },
}).overrideEditor(({ editor, getOption, tf: { insertBreak } }) => ({
  transforms: {
    /** Enter on an open toggle starts its content; on a closed one it starts a line after everything it hides. */
    insertBreak() {
      const entry = editor.api.block();
      if (!entry || entry[0].type !== KEYS.toggle || entry[1].length !== 1) return insertBreak();
      const [node, at] = entry;
      const id = node.id as string;
      const open = (getOption("openIds") as Set<string>).has(id);
      const level = indentOf(node);
      let after = at[0];
      if (!open)
        for (let i = at[0] + 1; i < editor.children.length && indentOf(editor.children[i] as TElement) > level; i++) after = i;
      editor.tf.insertNodes({ type: KEYS.p, ...(open || level ? { [KEYS.indent]: open ? level + 1 : level } : {}), children: [{ text: "" }] } as TElement, { at: [after + 1], select: true });
    },
  },
}));

export function ToggleElement(props: PlateElementProps) {
  const editor = useEditorRef();
  const id = props.element.id as string | undefined;
  const open = (usePluginOption(TogglePlugin, "openIds") as Set<string>).has(id ?? "");
  const flip = () => {
    if (!id) return;
    editor.setOption(TogglePlugin, "openIds", (() => {
      const next = new Set(editor.getOption(TogglePlugin, "openIds") as Set<string>);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    })());
  };
  return (
    <PlateElement {...props} attributes={{ ...props.attributes, "data-toggle": open ? "open" : "closed" } as typeof props.attributes} className="relative py-[3px] pl-7">
      <button
        type="button"
        contentEditable={false}
        aria-label={open ? "Collapse" : "Expand"}
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={flip}
        className="absolute top-[calc(3px+(1lh-1.5rem)/2)] left-0 flex size-6 cursor-pointer select-none items-center justify-center rounded-chip p-px text-muted-foreground transition-[background-color,color,transform] duration-100 ease-out-soft hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.94] [&_svg]:size-3.5"
      >
        <Icon name="chevron-right" weight="bold" className={cn("transition-transform duration-100 ease-snap", open ? "rotate-90" : "rotate-0")} />
      </button>
      {props.children}
    </PlateElement>
  );
}

export const TocPlugin = createPlatePlugin({ key: KEYS.toc, node: { isElement: true, isVoid: true } });

const DEPTH = { h1: 1, h2: 2, h3: 3 } as const;
const PAD = { 1: "pl-2.5", 2: "pl-6", 3: "pl-[38px]" } as const;
const textOf = (n: TElement): string => (n.children as Array<{ text?: string } & TElement>).map((c) => (typeof c.text === "string" ? c.text : textOf(c))).join("");

/** Links to every heading in the document; a click scrolls to it. */
export function TocElement(props: PlateElementProps) {
  const editor = useEditorRef();
  const key = useEditorSelector(
    (e) =>
      JSON.stringify(
        (e.children as TElement[]).flatMap((n, i) => (n.type in DEPTH && textOf(n).trim() ? [[i, DEPTH[n.type as keyof typeof DEPTH], textOf(n).trim()]] : [])),
      ),
    [],
  );
  const headings = JSON.parse(key) as Array<[number, 1 | 2 | 3, string]>;
  const go = (index: number) => {
    const node = editor.children[index];
    const el = node && editor.api.toDOMNode(node);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  return (
    <PlateElement {...props} className="my-1.5 p-0">
      <nav aria-label="Contents" contentEditable={false} className="flex flex-col gap-px border-l border-border py-0.5 pl-2">
        {headings.length ? (
          headings.map(([index, depth, title]) => (
            <button
              key={`${index}:${title}`}
              type="button"
              onClick={() => go(index)}
              className={cn(
                "relative block h-auto w-full cursor-pointer justify-start overflow-visible rounded-keycap py-1 pr-2 text-left text-body font-normal leading-5 text-muted-foreground transition-colors duration-100 ease-out-soft hover:bg-foreground/[0.04] hover:text-foreground",
                PAD[depth],
              )}
            >
              <span className="block truncate">{title}</span>
            </button>
          ))
        ) : (
          <div className="px-2.5 py-1 text-body text-muted-foreground">Add a heading to build the table of contents.</div>
        )}
      </nav>
      {props.children}
    </PlateElement>
  );
}
