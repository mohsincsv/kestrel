import { useTodoListElement, useTodoListElementState } from "@platejs/list/react";
import { cva } from "class-variance-authority";
import { isOrderedList } from "@platejs/list";
import type { TListElement } from "platejs";
import { PlateElement, type PlateElementProps, PlateLeaf, type PlateLeafProps, type RenderNodeWrapper, useEditorRef, useReadOnly, useSelected } from "platejs/react";
import { Popover } from "radix-ui";
import { useState } from "react";
import { cn } from "../../../lib/utils.js";
import { Icon } from "../../ui/icon.js";

// The canvas's block and mark components, with their class strings.

export function ParagraphElement(props: PlateElementProps) {
  return <PlateElement {...props} className="m-0 px-0 py-[3px]" />;
}

const heading = cva("relative mb-px py-[3px] text-foreground", {
  variants: {
    variant: {
      h1: "k-display mt-8 leading-[1.25]",
      h2: "k-heading-xl mt-6 leading-[1.3]",
      h3: "k-heading-lg mt-5 leading-[1.35]",
    },
  },
});

const headingAs = (variant: "h1" | "h2" | "h3") =>
  function HeadingElement(props: PlateElementProps) {
    return <PlateElement {...props} as={variant} className={heading({ variant })} />;
  };
export const H1Element = headingAs("h1");
export const H2Element = headingAs("h2");
export const H3Element = headingAs("h3");

export function BlockquoteElement(props: PlateElementProps) {
  return (
    <PlateElement
      {...props}
      as="blockquote"
      className="relative my-1.5 py-px pl-[18px] text-foreground/80 before:pointer-events-none before:absolute before:inset-y-1 before:left-0.5 before:w-[3px] before:rounded-full before:bg-foreground/20 before:content-['']"
    />
  );
}

export function HrElement(props: PlateElementProps) {
  const selected = useSelected();
  const readOnly = useReadOnly();
  return (
    <PlateElement {...props}>
      <div className={cn("group/hr py-3", !readOnly && "cursor-pointer")} contentEditable={false}>
        <hr
          className={cn(
            "h-px rounded-full border-none bg-border transition-[background-color,box-shadow] duration-100 ease-out-soft",
            !readOnly && "group-hover/hr:bg-border-strong",
            selected && "bg-border-strong ring-2 ring-ring/40 ring-offset-4 ring-offset-background",
          )}
        />
      </div>
      {props.children}
    </PlateElement>
  );
}

export function CodeLeaf(props: PlateLeafProps) {
  return (
    <PlateLeaf
      {...props}
      as="code"
      className="whitespace-pre-wrap rounded-chip border border-border bg-surface-2/80 px-[0.4em] py-px font-mono text-[0.86em] text-foreground [box-decoration-break:clone]"
    />
  );
}

/** The languages the code block highlights (lowlight's common set), with the names the picker shows. */
export const CODE_LANGUAGES: Array<{ value: string; label: string }> = [
  ["plaintext", "Plain text"], ["bash", "Bash"], ["c", "C"], ["cpp", "C++"], ["csharp", "C#"], ["css", "CSS"], ["diff", "Diff"], ["go", "Go"],
  ["graphql", "GraphQL"], ["ini", "INI"], ["java", "Java"], ["javascript", "JavaScript"], ["json", "JSON"], ["kotlin", "Kotlin"], ["less", "Less"],
  ["lua", "Lua"], ["makefile", "Makefile"], ["markdown", "Markdown"], ["objectivec", "Objective-C"], ["perl", "Perl"], ["php", "PHP"],
  ["python", "Python"], ["r", "R"], ["ruby", "Ruby"], ["rust", "Rust"], ["scss", "SCSS"], ["shell", "Shell"], ["sql", "SQL"], ["swift", "Swift"],
  ["typescript", "TypeScript"], ["xml", "HTML / XML"], ["yaml", "YAML"],
].map(([value, label]) => ({ value, label }));

const ALIASES: Record<string, string> = { js: "javascript", ts: "typescript", py: "python", sh: "bash", zsh: "bash", yml: "yaml", html: "xml", md: "markdown", rs: "rust", "c++": "cpp" };
const languageLabel = (lang: string) => CODE_LANGUAGES.find((l) => l.value === (ALIASES[lang] ?? lang))?.label ?? lang;

function LanguagePicker({ element }: { element: PlateElementProps["element"] }) {
  const editor = useEditorRef();
  const readOnly = useReadOnly();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const lang = typeof element.lang === "string" && element.lang ? element.lang : "plaintext";
  const shown = CODE_LANGUAGES.filter((l) => !query || l.label.toLowerCase().includes(query.toLowerCase()) || l.value.includes(query.toLowerCase()));
  const choose = (value: string) => {
    const at = editor.api.findPath(element);
    if (at) editor.tf.setNodes({ lang: value === "plaintext" ? undefined : value }, { at });
    setOpen(false);
    setQuery("");
  };
  if (readOnly) return <span className="k-kicker flex h-7 select-none items-center px-2">{languageLabel(lang)}</span>;
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label="Code language"
          className="k-kicker flex h-7 items-center gap-1 rounded-keycap px-2 transition-colors duration-150 hover:bg-foreground/[0.05] hover:text-foreground data-[state=open]:bg-foreground/[0.05] data-[state=open]:text-foreground"
        >
          {languageLabel(lang)}
          <Icon name="chevron-down" weight="bold" className="size-3 opacity-60" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={6} className="k-overlay z-50 w-[220px] overflow-hidden rounded-plate p-0 animate-[editor-pop_120ms_var(--ease-out-soft)_both]">
          <input
            autoFocus
            value={query}
            aria-label="Search languages"
            placeholder="Search languages"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && shown[0]) {
                e.preventDefault();
                choose(shown[0].value);
              }
            }}
            className="h-9 w-full border-b border-border/60 bg-transparent px-3 text-body text-foreground outline-none placeholder:text-muted-foreground"
          />
          <div role="listbox" className="max-h-[320px] overflow-y-auto p-1">
            {shown.length === 0 && <div className="px-2.5 py-2 text-body text-muted-foreground">No matching language</div>}
            {shown.map((l) => (
              <button
                key={l.value}
                type="button"
                role="option"
                aria-selected={l.value === (ALIASES[lang] ?? lang)}
                onClick={() => choose(l.value)}
                className="flex h-8 w-full items-center gap-2 rounded-keycap px-2 text-left text-body text-foreground/85 hover:bg-foreground/[0.05] hover:text-foreground"
              >
                <Icon name="check" weight="bold" className={cn("size-3.5", l.value === (ALIASES[lang] ?? lang) ? "opacity-100" : "opacity-0")} />
                {l.label}
              </button>
            ))}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function CodeBlockElement(props: PlateElementProps) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const text = (props.element.children as Array<{ children?: Array<{ text?: string }> }>).map((line) => (line.children ?? []).map((c) => c.text ?? "").join("")).join("\n");
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };
  return (
    <PlateElement {...props} className="my-3">
      <div className="code-hl group/code relative overflow-hidden rounded-plate k-recess">
        <div className="flex h-9 select-none items-center gap-1 border-b border-border/60 pr-1.5 pl-2" contentEditable={false}>
          <LanguagePicker element={props.element} />
          <div className="ml-auto flex items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-out-soft group-focus-within/code:opacity-100 group-hover/code:opacity-100">
            <button type="button" onClick={copy} className="h-7 rounded-keycap px-2 text-note font-medium text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground">
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
        <pre className="m-0 overflow-x-auto px-4 py-3.5 font-mono text-[length:var(--code-font-size,13px)] leading-[1.65] text-foreground/90 [tab-size:2]">
          <code>{props.children}</code>
        </pre>
      </div>
    </PlateElement>
  );
}

/** A highlighted token: lowlight's `hljs-*` classes, coloured by desktop.css under `.code-hl`. */
export function CodeSyntaxLeaf(props: PlateLeafProps) {
  return <PlateLeaf {...props} className={(props.leaf as { className?: string }).className} />;
}

export function CodeLineElement(props: PlateElementProps) {
  return <PlateElement {...props} className="block" />;
}

export function CalloutElement(props: PlateElementProps) {
  const icon = typeof props.element.icon === "string" && props.element.icon ? props.element.icon : "💡";
  return (
    <PlateElement {...props} className="my-1.5 flex rounded-plate border border-foreground/[0.06] bg-foreground/[0.035] py-3 pr-4 pl-3">
      <div className="flex w-full items-start gap-2.5" data-callout>
        <span contentEditable={false} className="flex size-7 shrink-0 select-none items-center justify-center rounded-keycap text-[18px] leading-none" aria-hidden>
          {icon}
        </span>
        <div className="min-w-0 flex-1 pt-[3px]">{props.children}</div>
      </div>
    </PlateElement>
  );
}

export function TableElement(props: PlateElementProps) {
  return (
    <PlateElement {...props} className="my-3 overflow-x-auto">
      <div className="w-fit min-w-full overflow-hidden rounded-plate border border-border">
        <table className="m-0 table h-px w-full border-separate border-spacing-0">
          <tbody className="min-w-full">{props.children}</tbody>
        </table>
      </div>
    </PlateElement>
  );
}

export function TableRowElement(props: PlateElementProps) {
  return <PlateElement {...props} as="tr" className="h-full [&:last-child>*]:border-b-0" />;
}

function cell(header: boolean) {
  return function TableCell(props: PlateElementProps) {
    return (
      <PlateElement
        {...props}
        as={header ? "th" : "td"}
        className={cn("relative h-full min-w-[120px] border-r border-b border-border p-0 text-left align-top last:border-r-0", header && "bg-foreground/[0.03] font-medium text-foreground")}
      >
        <div className="relative z-20 box-border h-full px-3 py-2">{props.children}</div>
      </PlateElement>
    );
  };
}
export const TableCellElement = cell(false);
export const TableCellHeaderElement = cell(true);

/** Wraps a list item in `ul`/`ol` and `li`, with a checkbox for to-dos (Plate's indent lists). */
export const BlockList: RenderNodeWrapper = (props) => {
  if (!props.element.listStyleType) return;
  return (wrapped) => <ListWrapper {...wrapped} />;
};

function ListWrapper(props: PlateElementProps) {
  const { listStart, listStyleType } = props.element as TListElement;
  const todo = listStyleType === "todo";
  const List = isOrderedList(props.element) ? "ol" : "ul";
  return (
    <List className={cn("relative m-0 p-0", todo ? "list-none" : List === "ol" ? "list-decimal" : "list-disc")} style={{ listStyleType: todo ? undefined : listStyleType }} start={listStart}>
      <li className={cn(todo ? "flex items-start gap-2 pl-0" : "ml-6 pl-0.5")}>
        {todo && <TodoBox {...props} />}
        <div className="min-w-0 flex-1">{props.children}</div>
      </li>
    </List>
  );
}

function TodoBox(props: PlateElementProps) {
  const state = useTodoListElementState({ element: props.element });
  const { checkboxProps } = useTodoListElement(state);
  return (
    <span contentEditable={false} className="flex h-[30px] items-center">
      <input
        type="checkbox"
        aria-label="Done"
        checked={Boolean(checkboxProps.checked)}
        onChange={(e) => checkboxProps.onCheckedChange?.(e.target.checked)}
        onMouseDown={checkboxProps.onMouseDown}
        className="size-4 cursor-pointer rounded-chip accent-foreground"
      />
    </span>
  );
}
