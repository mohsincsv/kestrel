import type { PlateElementProps } from "platejs/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ChartData } from "../../../../shared/doc-blocks.js";
import { cn } from "../../../lib/utils.js";
import { BlockElement, BlockError, BlockFrame, BlockLoading, ExpandDialog, FrameButton, JsonPanel, useBlockData, useDocContext } from "./frame.js";
import { SERIES, themeRgb, uiFont, useDark } from "./paint.js";

// The Chart block: a Vega-Lite spec in a ```vega-lite fence, drawn by vega-embed (loaded on first use), with pickers
// for the mark and the x, y and colour fields, and the spec as JSON. A `data.url` relative to the document reads that
// workspace file, so a chart can plot a CSV beside it.

type Spec = ChartData & { mark?: unknown; encoding?: Record<string, { field?: string; type?: string } | undefined>; data?: { values?: unknown; url?: string; format?: { type?: string } } };

const MARKS = [
  { value: "bar", label: "Bars" },
  { value: "line", label: "Line" },
  { value: "point", label: "Points" },
  { value: "area", label: "Area" },
];
const NONE = "";
const SAMPLE_ROWS = 50;

const markOf = (spec: Spec) => (typeof spec.mark === "string" ? spec.mark : ((spec.mark as { type?: string } | undefined)?.type ?? "bar"));
const fieldOf = (spec: Spec, channel: string) => spec.encoding?.[channel]?.field ?? NONE;

/** `notes/plan.md` + `data/runs.csv` → `notes/data/runs.csv`, or null when the url leaves the workspace or is absolute. */
function resolveBeside(docPath: string, url: string): string | null {
  if (/^([a-z]+:|\/)/i.test(url)) return null;
  const parts = docPath.split("/").slice(0, -1);
  for (const seg of url.split("/")) {
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

const formatFor = (path: string, given?: string) => given ?? (/\.tsv$/i.test(path) ? "tsv" : /\.json$/i.test(path) ? "json" : "csv");

async function readWorkspaceText(workspaceId: string, path: string): Promise<string> {
  const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/file?path=${encodeURIComponent(path)}`);
  const body = (await res.json().catch(() => ({}))) as { content?: string; error?: string };
  if (!res.ok || typeof body.content !== "string") throw new Error(body.error || `Could not read ${path}`);
  return body.content;
}

/** Every relative `data.url` in the spec replaced by that file's text as inline values, so Vega never fetches. */
async function inlineFiles(spec: Spec, doc: { workspaceId: string; path: string } | null): Promise<Spec> {
  const walk = async (node: unknown): Promise<unknown> => {
    if (Array.isArray(node)) return Promise.all(node.map(walk));
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      const data = value as { url?: unknown; format?: { type?: string } } | null;
      const path = key === "data" && doc && data && typeof data.url === "string" ? resolveBeside(doc.path, data.url) : null;
      if (path && doc) {
        const { url: _url, ...rest } = data as { url: string; format?: { type?: string } };
        out[key] = { ...rest, values: await readWorkspaceText(doc.workspaceId, path), format: { ...rest.format, type: formatFor(path, rest.format?.type) } };
      } else if (key === "data" && data && typeof data.url === "string") {
        // An absolute or out-of-workspace url would make Vega fetch it from the owner's browser, which a document an agent
        // wrote could use to send data out. Charts read only files in the workspace.
        throw new Error(`Charts read only files in this workspace; "${data.url}" is outside it.`);
      } else out[key] = await walk(value);
    }
    return out;
  };
  return (await walk(spec)) as Spec;
}

/** The first rows of the chart's data, for the field pickers: inline values, or the file a relative url names. */
function useRows(spec: Spec): Array<Record<string, unknown>> {
  const doc = useDocContext();
  const values = spec.data?.values;
  const url = spec.data?.url;
  const [loaded, setLoaded] = useState<Array<Record<string, unknown>>>([]);
  useEffect(() => {
    const path = !values && typeof url === "string" && doc ? resolveBeside(doc.path, url) : null;
    if (!path || !doc) return void setLoaded([]);
    let live = true;
    readWorkspaceText(doc.workspaceId, path)
      .then((text) => {
        if (!live) return;
        if (formatFor(path, spec.data?.format?.type) === "json") {
          const rows = JSON.parse(text) as unknown;
          return setLoaded(Array.isArray(rows) ? rows.slice(0, SAMPLE_ROWS) : []);
        }
        const sep = formatFor(path, spec.data?.format?.type) === "tsv" ? "\t" : ",";
        const [head = "", ...lines] = text.split(/\r?\n/, SAMPLE_ROWS + 1).filter(Boolean);
        const names = head.split(sep).map((h) => h.trim().replace(/^"|"$/g, ""));
        setLoaded(lines.map((line) => Object.fromEntries(line.split(sep).map((cell, i) => [names[i], cell.trim()]))));
      })
      .catch(() => live && setLoaded([]));
    return () => {
      live = false;
    };
  }, [doc, url, values, spec.data?.format?.type]);
  return Array.isArray(values) ? (values as Array<Record<string, unknown>>).slice(0, SAMPLE_ROWS) : loaded;
}

function fieldsOf(rows: Array<Record<string, unknown>>): Array<{ name: string; numeric: boolean }> {
  const names = [...new Set(rows.flatMap((r) => (r && typeof r === "object" ? Object.keys(r) : [])))];
  return names.map((name) => ({ name, numeric: rows.every((r) => r[name] === null || r[name] === undefined || r[name] === "" || Number.isFinite(Number(r[name]))) }));
}

function Picker({ label, value, options, onChange, disabled, allowNone }: { label: string; value: string; options: Array<{ value: string; label: string }>; onChange: (v: string) => void; disabled: boolean; allowNone?: boolean }) {
  return (
    <label className="flex items-center gap-2">
      <span className="text-note font-medium text-muted-foreground">{label}</span>
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="h-7 w-32 cursor-pointer rounded-keycap border border-transparent bg-transparent px-1.5 text-note text-foreground/85 outline-none transition-colors duration-150 hover:bg-foreground/[0.04] focus:border-border-strong disabled:cursor-default"
      >
        {allowNone && <option value={NONE}>None</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function Controls({ spec, rows, readOnly, onChange }: { spec: Spec; rows: Array<Record<string, unknown>>; readOnly: boolean; onChange: (s: Spec) => void }) {
  const fields = useMemo(() => fieldsOf(rows), [rows]);
  const options = fields.map((f) => ({ value: f.name, label: f.name }));
  const setMark = (type: string) => onChange({ ...spec, mark: typeof spec.mark === "object" && spec.mark ? { ...(spec.mark as object), type } : type });
  const setField = (channel: string, name: string) => {
    const encoding = { ...spec.encoding };
    if (name === NONE) delete encoding[channel];
    else {
      const numeric = fields.find((f) => f.name === name)?.numeric;
      const type = channel === "color" ? "nominal" : numeric ? "quantitative" : channel === "x" ? "ordinal" : "nominal";
      encoding[channel] = { ...encoding[channel], field: name, type };
    }
    onChange({ ...spec, encoding });
  };
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-border/60 bg-surface-2/40 px-4 py-2">
      <Picker label="Type" value={markOf(spec)} options={MARKS} onChange={setMark} disabled={readOnly} />
      {options.length > 0 && (
        <>
          <Picker label="X" value={fieldOf(spec, "x")} options={options} onChange={(v) => setField("x", v)} disabled={readOnly} allowNone />
          <Picker label="Y" value={fieldOf(spec, "y")} options={options} onChange={(v) => setField("y", v)} disabled={readOnly} allowNone />
          <Picker label="Colour" value={fieldOf(spec, "color")} options={options} onChange={(v) => setField("color", v)} disabled={readOnly} allowNone />
        </>
      )}
    </div>
  );
}

/** Vega config from the theme: quiet axes and labels in the foreground colour, the UI font, the series palette. */
function vegaConfig() {
  const fg = (a: number) => themeRgb("var(--foreground)", a);
  const font = uiFont();
  const text = { labelFont: font, titleFont: font, labelFontSize: 11, titleFontSize: 11, titleFontWeight: 500 };
  return {
    background: "transparent",
    autosize: { type: "fit", contains: "padding" },
    font,
    view: { stroke: "transparent" },
    mark: { color: SERIES[0] },
    axis: { domainColor: fg(0.15), gridColor: fg(0.06), tickColor: fg(0.15), labelColor: fg(0.45), titleColor: fg(0.4), ...text },
    axisX: { labelAngle: 0 },
    legend: { labelColor: fg(0.5), titleColor: fg(0.4), symbolStrokeColor: fg(0.45), ...text },
    title: { color: fg(0.75), font, fontSize: 13, fontWeight: 600 },
    range: { category: SERIES },
  };
}

export function VegaView({ spec, height = 280 }: { spec: Spec; height?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const doc = useDocContext();
  const dark = useDark();
  const [error, setError] = useState<string | null>(null);
  const [drawn, setDrawn] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let live = true;
    let finalize: (() => void) | undefined;
    void (async () => {
      try {
        const [{ default: embed }, resolved] = await Promise.all([import("vega-embed"), inlineFiles(spec, doc)]);
        const sized = "mark" in resolved ? { width: "container", height, ...resolved } : resolved;
        const result = await embed(el, sized as never, { actions: false, renderer: "svg", config: vegaConfig() as never });
        if (!live) return result.finalize();
        finalize = result.finalize;
        setError(null);
        setDrawn(true);
      } catch (err) {
        if (live) setError(err instanceof Error ? err.message : "The chart could not be drawn");
      }
    })();
    return () => {
      live = false;
      finalize?.();
    };
  }, [spec, height, doc, dark, attempt]);
  return (
    <div className="relative" data-chart-view>
      {!drawn && !error && (
        <div className="absolute inset-0">
          <BlockLoading height={height + 32} />
        </div>
      )}
      <div className={cn("px-4 py-4", error && "hidden")} style={drawn ? undefined : { minHeight: height + 32 }}>
        <div ref={ref} className="w-full [&_svg]:max-w-full" />
      </div>
      {error && <BlockError title="The chart could not be drawn" detail={error} onRetry={() => setAttempt((n) => n + 1)} />}
    </div>
  );
}

export function ChartElement(props: PlateElementProps) {
  const [spec, setSpec, readOnly] = useBlockData<Spec>(props.element, "chart");
  const rows = useRows(spec);
  const [showJson, setShowJson] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const url = typeof spec.data?.url === "string" ? spec.data.url : null;
  return (
    <BlockElement props={props}>
      <BlockFrame
        element={props.element}
        label="Chart"
        icon="chart-column"
        meta={url ? <span className="font-mono text-micro">{url}</span> : undefined}
        actions={<FrameButton icon="braces" label={showJson ? "Hide the spec" : "Open the chart spec"} active={showJson} onClick={() => setShowJson((v) => !v)} />}
        copyText={() => JSON.stringify(spec, null, 2)}
        copyLabel="Copy spec"
        onExpand={() => setExpanded(true)}
      >
        <Controls spec={spec} rows={rows} readOnly={readOnly} onChange={setSpec} />
        <VegaView spec={spec} />
        {showJson && <JsonPanel value={spec} onApply={setSpec} type="chart" readOnly={readOnly} />}
      </BlockFrame>
      <ExpandDialog open={expanded} onOpenChange={setExpanded} label="Chart" icon="chart-column">
        <div className="size-full overflow-auto">
          <VegaView spec={spec} height={560} />
        </div>
      </ExpandDialog>
    </BlockElement>
  );
}
