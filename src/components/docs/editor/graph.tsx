import type { PlateElementProps } from "platejs/react";
import type Sigma from "sigma";
import type GraphType from "graphology";
import { useEffect, useMemo, useRef, useState } from "react";
import type { GraphData } from "../../../../shared/doc-blocks.js";
import { Icon } from "../../ui/icon.js";
import { BlockElement, BlockError, BlockFrame, ExpandDialog, FrameButton, JsonPanel, useBlockData } from "./frame.js";
import { SERIES, themeRgb, uiFont, useDark } from "./paint.js";

// The Graph block: nodes and edges in a ```graph fence, drawn with Sigma on a graphology graph and laid out with
// ForceAtlas2 where a node has no position. Hovering a node dims everything but
// its neighbours; clicking one opens a row to rename it, link or unlink it, or delete it.

type Node = GraphData["nodes"][number];
const nameOf = (n: Node) => n.label ?? n.id;

/** ForceAtlas2 iterations: more for small graphs, fewer for large ones. */
const iterationsFor = (order: number) => Math.max(10, Math.min(150, Math.round(20000 / Math.max(1, order))));

function graphColors() {
  return { dim: themeRgb("var(--foreground)", 0.12), edge: themeRgb("var(--foreground)", 0.2), label: themeRgb("var(--foreground)", 0.55), tag: themeRgb("var(--surface-2)"), tagBorder: themeRgb("var(--foreground)", 0.2), tagText: themeRgb("var(--foreground)", 0.85) };
}

interface Libs {
  Graph: typeof GraphType;
  Sigma: typeof Sigma;
  fa2: typeof import("graphology-layout-forceatlas2").default;
}
let libs: Promise<Libs> | null = null;
const loadLibs = () =>
  (libs ??= Promise.all([import("graphology"), import("sigma"), import("graphology-layout-forceatlas2")]).then(([g, s, f]) => ({ Graph: g.default, Sigma: s.default, fa2: f.default })));

function GraphView({ data, focus, onHover, onSelect, className = "h-[400px]" }: { data: GraphData; focus: string | null; onHover: (id: string | null) => void; onSelect: (id: string | null) => void; className?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const sigma = useRef<Sigma | null>(null);
  const graph = useRef<GraphType | null>(null);
  const fa2 = useRef<Libs["fa2"] | null>(null);
  const hovered = useRef<string | null>(null);
  const handlers = useRef({ onHover, onSelect });
  handlers.current = { onHover, onSelect };
  const dark = useDark();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let live = true;
    void loadLibs().then(
      ({ Graph, Sigma, fa2: layout }) => {
        if (!live) return;
        const g = new Graph({ multi: true });
        let colors = graphColors();
        const font = uiFont();
        try {
          const s = new Sigma(g, el, {
            defaultNodeColor: SERIES[0],
            defaultEdgeColor: colors.edge,
            labelColor: { color: colors.label },
            labelFont: font,
            labelSize: 11,
            labelRenderedSizeThreshold: 0,
            renderEdgeLabels: false,
            defaultDrawNodeHover: (ctx, d) => {
              if (!d.label) return;
              ctx.font = `12px ${font}`;
              const w = ctx.measureText(d.label).width + 12;
              const x = d.x + d.size + 4;
              ctx.fillStyle = colors.tag;
              ctx.strokeStyle = colors.tagBorder;
              ctx.beginPath();
              ctx.roundRect(x + 0.5, d.y - 10.5, w - 1, 21, 6);
              ctx.fill();
              ctx.stroke();
              ctx.fillStyle = colors.tagText;
              ctx.fillText(d.label, x + 6, d.y + 4);
            },
            nodeReducer: (node, attrs) => {
              const h = hovered.current;
              return !h || h === node || g.areNeighbors(h, node) ? { ...attrs, highlighted: h === node } : { ...attrs, color: colors.dim, label: "" };
            },
            edgeReducer: (edge, attrs) => {
              const h = hovered.current;
              return !h || g.hasExtremity(edge, h) ? attrs : { ...attrs, hidden: true };
            },
          });
          s.on("enterNode", ({ node }) => {
            hovered.current = node;
            handlers.current.onHover(node);
            s.refresh({ skipIndexation: true });
          });
          s.on("leaveNode", () => {
            hovered.current = null;
            handlers.current.onHover(null);
            s.refresh({ skipIndexation: true });
          });
          s.on("clickNode", ({ node }) => handlers.current.onSelect(node));
          s.on("clickStage", () => handlers.current.onSelect(null));
          (s as Sigma & { recolor?: () => void }).recolor = () => {
            colors = graphColors();
            s.setSetting("defaultEdgeColor", colors.edge);
            s.setSetting("labelColor", { color: colors.label });
          };
          sigma.current = s;
          graph.current = g;
          fa2.current = layout;
          setReady(true);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
      (err: unknown) => live && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      live = false;
      sigma.current?.kill();
      sigma.current = null;
      graph.current = null;
    };
  }, []);

  useEffect(() => {
    const g = graph.current;
    const s = sigma.current;
    const layout = fa2.current;
    if (!ready || !g || !s || !layout) return;
    const before = new Map<string, { x: number; y: number }>();
    g.forEachNode((id, a) => before.set(id, { x: a.x as number, y: a.y as number }));
    g.clear();
    let unplaced = false;
    data.nodes.forEach((n, i) => {
      if (g.hasNode(n.id)) return;
      const angle = (i / Math.max(1, data.nodes.length)) * Math.PI * 2;
      const at = n.x !== undefined && n.y !== undefined ? { x: n.x, y: n.y } : before.get(n.id);
      if (!at) unplaced = true;
      g.addNode(n.id, { label: nameOf(n), x: at?.x ?? Math.cos(angle), y: at?.y ?? Math.sin(angle), color: SERIES[i % SERIES.length], given: n.size });
    });
    for (const e of data.edges) if (g.hasNode(e.source) && g.hasNode(e.target)) g.addEdge(e.source, e.target, { label: e.label });
    g.updateEachNodeAttributes((id, a) => ({ ...a, size: 4 + Math.sqrt((a.given as number | undefined) ?? g.degree(id)) * 3 }));
    if (unplaced) layout.assign(g, { iterations: iterationsFor(g.order), settings: layout.inferSettings(g) });
    if (hovered.current && !g.hasNode(hovered.current)) hovered.current = null;
    s.refresh();
  }, [data, ready]);

  useEffect(() => {
    const s = sigma.current as (Sigma & { recolor?: () => void }) | null;
    if (!ready || !s) return;
    const t = window.setTimeout(() => {
      s.recolor?.();
      s.refresh();
    }, 0);
    return () => window.clearTimeout(t);
  }, [dark, ready]);

  useEffect(() => {
    const s = sigma.current;
    if (!ready || !s || !focus || !graph.current?.hasNode(focus)) return;
    hovered.current = focus;
    const d = s.getNodeDisplayData(focus);
    if (d) void s.getCamera().animate({ x: d.x, y: d.y, ratio: 0.4 }, { duration: 400 });
    s.refresh({ skipIndexation: true });
  }, [focus, ready]);

  if (error) return <BlockError title="The graph could not be drawn" detail={error} />;
  const camera = () => sigma.current?.getCamera();
  return (
    <div className={`relative w-full ${className}`} data-graph-view={ready || undefined}>
      <div ref={box} className="size-full" />
      {ready && (
        <div className="k-overlay absolute right-3 bottom-3 flex items-center gap-0.5 rounded-plate p-1">
          <FrameButton icon="minus" label="Zoom out" onClick={() => void camera()?.animatedUnzoom({ duration: 200 })} />
          <FrameButton icon="plus" label="Zoom in" onClick={() => void camera()?.animatedZoom({ duration: 200 })} />
          <FrameButton icon="scan" label="Fit" onClick={() => void camera()?.animatedReset({ duration: 250 })} />
        </div>
      )}
    </div>
  );
}

function NodeRow({ data, node, readOnly, update, onDeleted }: { data: GraphData; node: Node; readOnly: boolean; update: (fn: (d: GraphData) => GraphData) => void; onDeleted: () => void }) {
  const [name, setName] = useState(nameOf(node));
  useEffect(() => setName(nameOf(node)), [node]);
  const linked = new Set(data.edges.flatMap((e) => (e.source === node.id ? [e.target] : e.target === node.id ? [e.source] : [])));
  const others = data.nodes.filter((n) => n.id !== node.id && !linked.has(n.id));
  const rename = () => {
    const next = name.trim();
    if (next && next !== nameOf(node)) update((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === node.id ? { ...n, label: next } : n)) }));
  };
  return (
    <div className="flex animate-fade-in flex-wrap items-center gap-2 border-t border-border/60 bg-surface-2/40 px-4 py-2.5" data-graph-node-row={node.id}>
      <input
        value={name}
        readOnly={readOnly}
        aria-label="Node name"
        onChange={(e) => setName(e.target.value)}
        onBlur={rename}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        className="h-8 w-48 rounded-keycap border border-border bg-surface-1 px-2.5 text-body text-foreground shadow-recess outline-none transition-[border-color,box-shadow] duration-150 ease-out-soft focus:border-border-strong focus:ring-2 focus:ring-ring/25"
      />
      <div className="flex flex-wrap items-center gap-1">
        {[...linked].map((id) => {
          const other = data.nodes.find((n) => n.id === id);
          return (
            <button
              key={id}
              type="button"
              disabled={readOnly}
              aria-label={`Remove the link to ${other ? nameOf(other) : id}`}
              onClick={() => update((d) => ({ ...d, edges: d.edges.filter((e) => !((e.source === node.id && e.target === id) || (e.target === node.id && e.source === id))) }))}
              className="k-pill k-tone-idle pr-1.5 pl-2 text-foreground/70 transition-colors duration-100 ease-snap hover:border-border-strong hover:text-foreground disabled:pointer-events-none"
            >
              {other ? nameOf(other) : id}
              {!readOnly && <Icon name="x" className="size-3 text-foreground/35" />}
            </button>
          );
        })}
      </div>
      {!readOnly && others.length > 0 && (
        <select
          aria-label="Connect to a node"
          value=""
          onChange={(e) => e.target.value && update((d) => ({ ...d, edges: [...d.edges, { source: node.id, target: e.target.value }] }))}
          className="h-7 w-40 cursor-pointer rounded-keycap bg-transparent px-1.5 text-note text-foreground/80 outline-none hover:bg-foreground/[0.04]"
        >
          <option value="">Link to…</option>
          {others.map((n) => (
            <option key={n.id} value={n.id}>
              {nameOf(n)}
            </option>
          ))}
        </select>
      )}
      {!readOnly && (
        <span className="ml-auto">
          <FrameButton
            icon="trash-2"
            label="Delete node"
            className="hover:text-fault-ink"
            onClick={() => {
              update((d) => ({ nodes: d.nodes.filter((n) => n.id !== node.id), edges: d.edges.filter((e) => e.source !== node.id && e.target !== node.id) }));
              onDeleted();
            }}
          />
        </span>
      )}
    </div>
  );
}

export function GraphElement(props: PlateElementProps) {
  const [data, setData, readOnly] = useBlockData<GraphData>(props.element, "graph");
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [showJson, setShowJson] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const found = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? (data.nodes.find((n) => nameOf(n).toLowerCase().includes(q))?.id ?? null) : null;
  }, [data.nodes, query]);
  const pointed = data.nodes.find((n) => n.id === (hovered ?? found));
  const chosen = data.nodes.find((n) => n.id === selected);
  const addNode = () => {
    const id = `n_${Math.random().toString(36).slice(2, 8)}`;
    setData((d) => ({ ...d, nodes: [...d.nodes, { id, label: "New node" }], edges: selected ? [...d.edges, { source: selected, target: id }] : d.edges }));
    setSelected(id);
  };
  const links = pointed ? data.edges.filter((e) => e.source === pointed.id || e.target === pointed.id).length : 0;
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return (
    <BlockElement props={props}>
      <BlockFrame
        element={props.element}
        label="Graph"
        icon="share-2"
        meta={`${count(data.nodes.length, "node", "nodes")} · ${count(data.edges.length, "link", "links")}`}
        actions={
          <>
            {!readOnly && <FrameButton icon="plus" text="Node" label={selected ? "Add a node linked to the selected one" : "Add a node"} onClick={addNode} />}
            <FrameButton icon="braces" label={showJson ? "Hide JSON" : "Edit JSON"} active={showJson} onClick={() => setShowJson((v) => !v)} />
          </>
        }
        copyText={() => JSON.stringify(data, null, 2)}
        copyLabel="Copy JSON"
        onExpand={() => setExpanded(true)}
      >
        <div className="flex h-10 items-center border-b border-border/60 px-4 transition-colors duration-150 focus-within:bg-foreground/[0.02]">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
            placeholder="Find a node"
            aria-label="Find a node"
            className="w-full bg-transparent text-body text-foreground/80 outline-none placeholder:text-muted-foreground"
          />
        </div>
        {expanded ? <div className="h-[400px]" /> : <GraphView data={data} focus={found ?? selected} onHover={setHovered} onSelect={setSelected} />}
        {chosen ? (
          <NodeRow data={data} node={chosen} readOnly={readOnly} update={setData} onDeleted={() => setSelected(null)} />
        ) : (
          <div className="flex h-9 items-center border-t border-border/60 px-4 text-note text-muted-foreground">
            {pointed ? `${nameOf(pointed)} · ${count(links, "link", "links")}` : "Hover a node to trace its links. Click to edit."}
          </div>
        )}
        {showJson && <JsonPanel value={data} onApply={setData} type="graph" readOnly={readOnly} />}
      </BlockFrame>
      <ExpandDialog open={expanded} onOpenChange={setExpanded} label="Graph" icon="share-2">
        <GraphView data={data} focus={found ?? selected} onHover={setHovered} onSelect={setSelected} className="h-full" />
      </ExpandDialog>
    </BlockElement>
  );
}
