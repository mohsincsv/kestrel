import katex from "katex";
import { createPlatePlugin, PlateElement, type PlateElementProps, useEditorRef, useReadOnly, useSelected } from "platejs/react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { renderMermaid } from "../../../lib/mermaid.js";
import { cn } from "../../../lib/utils.js";
import { Icon } from "../../ui/icon.js";

// Equations (KaTeX) and diagrams (Mermaid) in the canvas.

/** KaTeX options: errors draw in amber instead of throwing, and `\f` is a function-call macro. */
function tex(expression: string, displayMode: boolean): string {
  return katex.renderToString(expression, {
    displayMode,
    throwOnError: false,
    strict: "warn",
    output: "htmlAndMathml",
    trust: false,
    errorColor: "var(--accent-amber, #d97706)",
    macros: { "\\f": "#1f(#2)" },
  });
}

function useSetNode(element: PlateElementProps["element"]) {
  const editor = useEditorRef();
  return (patch: Record<string, unknown>) => {
    const at = editor.api.findPath(element);
    if (at) editor.tf.setNodes(patch, { at });
  };
}

/** A textarea that commits on Enter (Shift+Enter for a new line) and reverts on Escape. */
function TexInput({ value, onChange, onDone, placeholder, inline }: { value: string; onChange: (v: string) => void; onDone: (commit: boolean) => void; placeholder: string; inline?: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      onDone(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onDone(false);
    }
  };
  return (
    <textarea
      ref={ref}
      value={value}
      rows={inline ? 1 : Math.max(2, value.split("\n").length)}
      placeholder={placeholder}
      spellCheck={false}
      aria-label="TeX source"
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      onBlur={() => onDone(true)}
      className="block w-full resize-none rounded-keycap border border-border bg-surface-1 px-3 py-2 font-mono text-body leading-6 text-foreground shadow-recess outline-none focus:border-border-strong focus:ring-4 focus:ring-ring/10"
    />
  );
}

function useTexEditing(element: PlateElementProps["element"]) {
  const setNode = useSetNode(element);
  const current = typeof element.texExpression === "string" ? element.texExpression : "";
  const [editing, setEditing] = useState(false);
  const before = useRef(current);
  return {
    current,
    editing,
    start: () => {
      before.current = current;
      setEditing(true);
    },
    change: (v: string) => setNode({ texExpression: v }),
    done: (commit: boolean) => {
      if (!commit) setNode({ texExpression: before.current });
      setEditing(false);
    },
  };
}

export function EquationElement(props: PlateElementProps) {
  const selected = useSelected();
  const readOnly = useReadOnly();
  const eq = useTexEditing(props.element);
  const html = useMemo(() => (eq.current.trim() ? tex(eq.current, true) : ""), [eq.current]);
  return (
    <PlateElement {...props} className="my-1">
      <div contentEditable={false} data-equation>
        <div
          role="button"
          tabIndex={-1}
          onClick={() => !readOnly && eq.start()}
          data-selected={selected || undefined}
          className={cn(
            "group flex cursor-pointer select-none items-center justify-center rounded-plate outline-2 outline-offset-2 outline-transparent transition-[background-color,outline-color] duration-150 ease-out-soft hover:bg-foreground/[0.03] data-[selected]:bg-foreground/[0.04] data-[selected]:outline-ring/60",
            html ? "overflow-x-auto px-3 py-2" : "k-recess justify-start px-3.5 py-3",
          )}
        >
          {html ? (
            <span dangerouslySetInnerHTML={{ __html: html }} />
          ) : (
            <span className="flex h-7 w-full items-center gap-2.5 whitespace-nowrap text-body text-muted-foreground">
              <Icon name="radical" className="size-5" />
              Add a TeX equation
            </span>
          )}
        </div>
        {eq.editing && (
          <div className="mt-1.5">
            <TexInput value={eq.current} onChange={eq.change} onDone={eq.done} placeholder={"f(x) = \\int_0^1 x^2\\,dx"} />
          </div>
        )}
      </div>
      {props.children}
    </PlateElement>
  );
}

export function InlineEquationElement(props: PlateElementProps) {
  const readOnly = useReadOnly();
  const eq = useTexEditing(props.element);
  const html = useMemo(() => (eq.current.trim() ? tex(eq.current, false) : ""), [eq.current]);
  return (
    <PlateElement {...props} as="span" className="inline">
      <span contentEditable={false} data-inline-equation className="relative">
        <span
          role="button"
          tabIndex={-1}
          onClick={() => !readOnly && eq.start()}
          className="cursor-pointer rounded-chip px-0.5 transition-colors duration-100 hover:bg-foreground/[0.05]"
        >
          {html ? <span dangerouslySetInnerHTML={{ __html: html }} /> : <span className="text-muted-foreground">New equation</span>}
        </span>
        {eq.editing && (
          <span className="absolute left-0 top-full z-50 mt-1 block w-72">
            <TexInput inline value={eq.current} onChange={eq.change} onDone={eq.done} placeholder="E = mc^2" />
          </span>
        )}
      </span>
      {props.children}
    </PlateElement>
  );
}

/** The `code_drawing` node: `{ type, data: { drawingType, code } }`, stored on disk as a ```mermaid fence. */
export const CODE_DRAWING = "code_drawing";
export const CodeDrawingPlugin = createPlatePlugin({ key: CODE_DRAWING, node: { isElement: true, isVoid: true } });

export interface DrawingData {
  drawingType?: string;
  code?: string;
}

function useMermaid(code: string): { svg: string | null; error: string | null; loading: boolean } {
  const [state, setState] = useState<{ svg: string | null; error: string | null; loading: boolean }>({ svg: null, error: null, loading: false });
  useEffect(() => {
    if (!code.trim()) return void setState({ svg: null, error: null, loading: false });
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    const timer = setTimeout(() => {
      renderMermaid(code).then(
        (svg) => live && setState({ svg, error: null, loading: false }),
        (err: unknown) => live && setState((s) => ({ svg: s.svg, error: err instanceof Error ? err.message : String(err), loading: false })),
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [code]);
  return state;
}

export function CodeDrawingElement(props: PlateElementProps) {
  const selected = useSelected();
  const readOnly = useReadOnly();
  const setNode = useSetNode(props.element);
  const data = (props.element.data ?? {}) as DrawingData;
  const code = data.code ?? "";
  const [showCode, setShowCode] = useState(!code.trim());
  const { svg, error, loading } = useMermaid(code);
  const both = showCode && !readOnly;
  return (
    <PlateElement {...props}>
      <figure
        contentEditable={false}
        aria-label="Diagram"
        data-selected={selected || undefined}
        data-diagram
        className="group/block relative my-3 min-w-0 overflow-hidden rounded-overlay k-wash outline-2 outline-offset-2 outline-transparent transition-[outline-color,box-shadow,border-color] duration-150 ease-out-soft data-[selected]:outline-ring/60"
      >
        <figcaption className="flex h-9 min-w-0 items-center gap-2 border-b border-border pr-1.5 pl-3">
          <span aria-hidden className="flex shrink-0 text-muted-foreground [&_svg]:size-3.75">
            <Icon name="workflow" />
          </span>
          <span className="min-w-0 flex-1 truncate text-body font-medium text-foreground/80">Diagram</span>
          <span className="hidden shrink-0 truncate text-note k-num text-foreground/40 sm:block">{data.drawingType ?? "Mermaid"}</span>
          {!readOnly && (
            <button
              type="button"
              onClick={() => setShowCode((v) => !v)}
              className="h-7 shrink-0 rounded-keycap px-2 text-note font-medium text-muted-foreground opacity-0 transition-opacity duration-150 ease-out-soft hover:bg-foreground/[0.05] hover:text-foreground group-hover/block:opacity-100 group-data-[selected]/block:opacity-100"
            >
              {showCode ? "Hide source" : "Edit source"}
            </button>
          )}
        </figcaption>
        <div className={cn(both && "grid md:grid-cols-2")}>
          {both && (
            <div className="min-w-0 border-b border-border/60 bg-surface-2/70 md:border-r md:border-b-0">
              <textarea
                value={code}
                aria-label="Diagram source"
                spellCheck={false}
                rows={8}
                placeholder={"flowchart LR\n  A[Start] --> B{Ready?}\n  B -->|yes| C[Ship]"}
                onChange={(e) => setNode({ data: { ...data, drawingType: data.drawingType ?? "Mermaid", code: e.target.value } })}
                className="block h-full min-h-[180px] w-full resize-none bg-transparent px-4 py-3 font-mono text-note leading-6 text-foreground/90 outline-none placeholder:text-foreground/30"
              />
            </div>
          )}
          {!code.trim() ? (
            <div className="flex min-h-[180px] flex-col items-center justify-center gap-1 px-6 text-center">
              <p className="k-heading-sm text-foreground">Empty diagram</p>
              <p className="text-body text-muted-foreground">Write Mermaid in the code pane and it draws as you type.</p>
            </div>
          ) : (
            <div className="min-w-0">
              {svg && (
                <div
                  data-diagram-svg
                  onDoubleClick={() => !readOnly && setShowCode(true)}
                  className={cn("flex min-h-[160px] items-center justify-center overflow-x-auto px-5 py-6 transition-opacity duration-150 ease-out-soft [&_svg]:max-w-full", (loading || error) && "opacity-60")}
                  dangerouslySetInnerHTML={{ __html: svg }}
                />
              )}
              {!svg && loading && <div className="min-h-[160px] animate-pulse bg-foreground/[0.02]" />}
              {error && (
                <div className={cn("px-4 py-3 text-note text-frontier-ink", svg && "border-t border-border/60")}>
                  {svg ? "The latest change doesn't parse." : "This diagram doesn't parse."} {error.split("\n")[0]}
                </div>
              )}
            </div>
          )}
        </div>
      </figure>
      {props.children}
    </PlateElement>
  );
}
