import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { type PlateElementProps, useEditorRef, useReadOnly } from "platejs/react";
import { type ComponentType, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DATA_BLOCKS, type DrawingData } from "../../../../shared/doc-blocks.js";
import { cn } from "../../../lib/utils.js";
import { Icon } from "../../ui/icon.js";
import { CODE_DRAWING } from "./blocks.js";
import { BlockElement, BlockError, BlockFrame, BlockLoading, ExpandDialog, FrameButton } from "./frame.js";
import { themeRgb, useDark } from "./paint.js";

// The Drawing block: an Excalidraw scene in an ```excalidraw fence. It shows as a picture until
// clicked; then Excalidraw (loaded on first use, fonts served from /excalidraw/) edits it in place. A change reaches the
// node 400 ms after the last stroke, and a collaborator's change is reconciled into the open scene element by element.

type Elements = DrawingData["elements"];
type ExcalidrawModule = typeof import("@excalidraw/excalidraw");

if (typeof window !== "undefined") (window as unknown as { EXCALIDRAW_ASSET_PATH: string }).EXCALIDRAW_ASSET_PATH = "/excalidraw/";

let lib: Promise<ExcalidrawModule> | null = null;
const loadExcalidraw = () =>
  (lib ??= Promise.all([import("@excalidraw/excalidraw"), import("@excalidraw/excalidraw/index.css")]).then(async ([mod]) => {
    await document.fonts.load("16px Excalifont").catch(() => {});
    return mod;
  }));

const WRITE_DELAY_MS = 400;
const UI_OPTIONS = { canvasActions: { export: false as const, loadScene: false, saveToActiveFile: false, toggleTheme: null } };

/** What a scene's content is, ignoring selection, scroll and the like: each element's id and version, and the canvas colour. */
const sceneKey = (elements: readonly { id: string; version: number; versionNonce?: number }[], background?: string) =>
  `${background ?? ""}|${elements.map((e) => `${e.id}:${e.version}:${e.versionNonce ?? 0}`).join(",")}`;

/** White, near-black and transparent canvases follow the theme instead. */
const canvasColor = (c?: string) => (!c || c === "transparent" || ["#ffffff", "#fff", "#121212"].includes(c.toLowerCase()) ? "transparent" : c);

const live = (data: DrawingData | undefined): Elements => (Array.isArray(data?.elements) ? data.elements.filter((e) => !e.isDeleted) : []);

function useDrawingData(element: PlateElementProps["element"]): DrawingData {
  const data = element.data as DrawingData | undefined;
  return data && !DATA_BLOCKS.excalidraw.validate(data) ? data : DATA_BLOCKS.excalidraw.initial();
}

/** The scene as an SVG picture, with black strokes drawn in the theme's foreground so it reads in both themes. */
function usePicture(data: DrawingData) {
  const dark = useDark();
  const elements = useMemo(() => live(data), [data]);
  const background = data.state?.viewBackgroundColor;
  const [picture, setPicture] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!elements.length) return;
    let on = true;
    void loadExcalidraw()
      .then(async ({ exportToSvg }) => {
        const ink = themeRgb("var(--foreground)");
        const black = new Set(["#1e1e1e", "#000000", "#000"]);
        const shown = elements.map((e) => {
          const el = { ...e } as Record<string, unknown>;
          if (typeof el.strokeColor === "string" && black.has(el.strokeColor.toLowerCase())) el.strokeColor = ink;
          if (typeof el.backgroundColor === "string" && black.has(el.backgroundColor.toLowerCase())) el.backgroundColor = ink;
          return el;
        });
        const filled = canvasColor(background) !== "transparent";
        const svg = await exportToSvg({
          elements: shown as never,
          appState: { exportBackground: filled, viewBackgroundColor: filled ? background : "transparent", exportWithDarkMode: false } as never,
          files: null,
          exportPadding: 16,
        });
        if (on) {
          setPicture(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.outerHTML)}`);
          setError(null);
        }
      })
      .catch((err: unknown) => on && setError(err instanceof Error ? err.message : "This drawing will not render"));
    return () => {
      on = false;
    };
  }, [elements, background, dark, attempt]);
  return { empty: elements.length === 0, picture, error, retry: () => setAttempt((n) => n + 1) };
}

function SceneEditor({ element, data, readOnly }: { element: PlateElementProps["element"]; data: DrawingData; readOnly: boolean }) {
  const editor = useEditorRef();
  const dark = useDark();
  const [Excalidraw, setExcalidraw] = useState<ComponentType<Record<string, unknown>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reconcile = useRef<ExcalidrawModule["reconcileElements"] | null>(null);
  const api = useRef<ExcalidrawImperativeAPI | null>(null);
  const written = useRef(sceneKey(data.elements, data.state?.viewBackgroundColor));
  const latest = useRef({ element, data });
  latest.current = { element, data };
  const timer = useRef<number | undefined>(undefined);
  const pending = useRef<{ elements: Elements; background?: string } | null>(null);

  useEffect(() => {
    let on = true;
    loadExcalidraw().then(
      (mod) => {
        if (!on) return;
        reconcile.current = mod.reconcileElements;
        setExcalidraw(() => mod.Excalidraw as unknown as ComponentType<Record<string, unknown>>);
      },
      (err: unknown) => on && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      on = false;
    };
  }, []);

  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    const next = pending.current;
    pending.current = null;
    if (!next) return;
    const at = editor.api.findPath(latest.current.element);
    if (!at) return;
    const mermaid = latest.current.data.mermaid;
    editor.tf.setNodes({ data: { elements: next.elements, state: { viewBackgroundColor: next.background }, ...(mermaid ? { mermaid } : {}) } }, { at });
  }, [editor]);
  useEffect(() => flush, [flush]);

  const onChange = useCallback(
    (elements: readonly Elements[number][], appState: { viewBackgroundColor?: string }) => {
      const key = sceneKey(elements, appState.viewBackgroundColor);
      if (key === written.current) return;
      written.current = key;
      pending.current = { elements: structuredClone(elements) as Elements, background: appState.viewBackgroundColor };
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(flush, WRITE_DELAY_MS);
    },
    [flush],
  );

  // A collaborator's (or an agent's) change: reconcile it into the open scene instead of replacing what is being drawn.
  useEffect(() => {
    const key = sceneKey(data.elements, data.state?.viewBackgroundColor);
    const scene = api.current;
    if (!scene || !reconcile.current || key === written.current) return;
    written.current = key;
    const merged = reconcile.current(scene.getSceneElementsIncludingDeleted() as never, data.elements as never, scene.getAppState());
    scene.updateScene({ elements: merged, ...(data.state?.viewBackgroundColor ? { appState: { viewBackgroundColor: canvasColor(data.state.viewBackgroundColor) } } : {}) } as never);
  }, [data]);

  const initialData = useMemo(
    () => ({ elements: structuredClone(data.elements), appState: { viewBackgroundColor: canvasColor(data.state?.viewBackgroundColor), currentItemRoundness: "round" }, scrollToContent: true }),
    // Seeded once: later changes arrive through the reconcile effect above.
    [],
  );

  if (error) return <BlockError title="The drawing editor could not load" detail={error} />;
  if (!Excalidraw) return <BlockLoading height={520} />;
  return (
    <Excalidraw
      initialData={initialData}
      excalidrawAPI={(a: ExcalidrawImperativeAPI) => (api.current = a)}
      onChange={readOnly ? undefined : onChange}
      theme={dark ? "dark" : "light"}
      viewModeEnabled={readOnly}
      UIOptions={UI_OPTIONS}
      autoFocus={false}
    />
  );
}

async function exportPng(data: DrawingData, dark: boolean) {
  const { exportToBlob } = await loadExcalidraw();
  const background = data.state?.viewBackgroundColor;
  const blob = await exportToBlob({
    elements: live(data) as never,
    appState: { exportBackground: true, viewBackgroundColor: background && background !== "transparent" ? background : dark ? "#16181c" : "#fbfaf8", exportWithDarkMode: dark } as never,
    files: null,
    exportPadding: 24,
    mimeType: "image/png",
  });
  const href = URL.createObjectURL(blob);
  Object.assign(document.createElement("a"), { href, download: "drawing.png" }).click();
  window.setTimeout(() => URL.revokeObjectURL(href), 1000);
}

export function DrawingElement(props: PlateElementProps) {
  const editor = useEditorRef();
  const readOnly = useReadOnly();
  const dark = useDark();
  const data = useDrawingData(props.element);
  const { empty, picture, error, retry } = usePicture(data);
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const inPlace = editing && !readOnly && !expanded;
  const backToMermaid = () => {
    const at = editor.api.findPath(props.element);
    if (!at || !data.mermaid || !window.confirm("Go back to the Mermaid diagram? Changes made in the drawing are discarded.")) return;
    editor.tf.withoutNormalizing(() => {
      editor.tf.removeNodes({ at });
      editor.tf.insertNodes({ type: CODE_DRAWING, data: { drawingType: "Mermaid", code: data.mermaid }, children: [{ text: "" }] } as never, { at, select: true });
    });
  };
  return (
    <BlockElement props={props}>
      <BlockFrame
        element={props.element}
        label="Drawing"
        icon="pen-tool"
        actions={
          <>
            {data.mermaid && !readOnly && <FrameButton icon="undo-2" text="Back to Mermaid" label="Back to Mermaid" onClick={backToMermaid} />}
            {inPlace ? <FrameButton icon="check" text="Done" label="Done" active onClick={() => setEditing(false)} /> : !readOnly && <FrameButton icon="pen-tool" text="Edit" label="Edit" onClick={() => setEditing(true)} />}
          </>
        }
        onDownload={empty ? undefined : () => void exportPng(data, dark)}
        downloadLabel="Export PNG"
        onExpand={() => setExpanded(true)}
      >
        {inPlace ? (
          <div className="excal-skin h-[520px] animate-fade-in" data-drawing-editor>
            <SceneEditor element={props.element} data={data} readOnly={readOnly} />
          </div>
        ) : expanded ? (
          <div className="h-[240px]" />
        ) : (
          <button
            type="button"
            disabled={readOnly && empty}
            onClick={() => (readOnly ? setExpanded(true) : setEditing(true))}
            aria-label={readOnly ? "View drawing" : "Edit drawing"}
            className="group/preview relative block w-full cursor-pointer text-left outline-none focus-visible:bg-surface-2 disabled:cursor-default"
          >
            {empty ? (
              <div className="dot-grid flex h-[220px] flex-col items-center justify-center gap-1 text-center">
                <p className="k-heading-sm text-foreground">Empty drawing</p>
                <p className="text-body text-muted-foreground">{readOnly ? "Nothing has been drawn yet." : "Click to sketch."}</p>
              </div>
            ) : error ? (
              <BlockError title="This drawing will not render" detail={error} onRetry={retry} />
            ) : picture ? (
              <div className="flex min-h-[200px] items-center justify-center px-5 py-6">
                <img src={picture} alt="Drawing" draggable={false} data-drawing-picture className="max-h-[480px] max-w-full" />
              </div>
            ) : (
              <BlockLoading height={240} />
            )}
            {!readOnly && !empty && (
              <span
                className={cn(
                  "k-overlay pointer-events-none absolute right-3 bottom-3 flex h-7 items-center gap-1.5 rounded-keycap px-2.5 text-note font-medium text-foreground/80",
                  "translate-y-1 opacity-0 transition-[opacity,transform] duration-150 ease-out-soft group-hover/preview:translate-y-0 group-hover/preview:opacity-100",
                )}
              >
                <Icon name="pen-tool" className="size-3.5" />
                Click to edit
              </span>
            )}
          </button>
        )}
      </BlockFrame>
      <ExpandDialog open={expanded} onOpenChange={setExpanded} label="Drawing" icon="pen-tool">
        <div className="excal-skin size-full">
          <SceneEditor element={props.element} data={data} readOnly={readOnly} />
        </div>
      </ExpandDialog>
    </BlockElement>
  );
}
