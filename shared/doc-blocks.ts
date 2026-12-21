// The canvas's data blocks, shared by the editor
// and the lead's `documents` tool.
//
// A data block is a void Plate node `{ type, data, children: [{ text: "" }] }`. On disk it is a fenced block whose
// language names the block and whose content is `data` as pretty JSON, one block per fence. A fence whose JSON
// does not parse, or fails the block's check, stays an ordinary code block, so nothing in a file is ever lost.

/** A Vega-Lite spec, kept as the author wrote it. */
export type ChartData = Record<string, unknown>;

export interface GraphData {
  nodes: Array<{ id: string; label?: string; x?: number; y?: number; size?: number }>;
  edges: Array<{ source: string; target: string; label?: string }>;
}

/** An Excalidraw scene: its elements, the canvas colour, and the Mermaid source when it was converted from a diagram. */
export interface DrawingData {
  elements: Array<{ id: string; version: number; isDeleted?: boolean } & Record<string, unknown>>;
  state?: { viewBackgroundColor?: string };
  mermaid?: string;
}

interface DataBlockSpec<T> {
  /** The fence's language on disk. */
  lang: string;
  /** What a new block from the slash menu holds. */
  initial(): T;
  /** null when the value is a valid block, else what is wrong, in words. */
  validate(value: unknown): string | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const VIEW_KEYS = ["mark", "layer", "concat", "hconcat", "vconcat", "facet", "repeat"];

function validateChart(value: unknown): string | null {
  if (!isObject(value)) return "A chart is one Vega-Lite spec object.";
  return VIEW_KEYS.some((k) => k in value) ? null : 'Add a "mark", or build the chart from "layer" or "concat" views.';
}

function validateGraph(value: unknown): string | null {
  if (!isObject(value) || !Array.isArray(value.nodes) || !Array.isArray(value.edges)) return 'A graph is two lists, "nodes" and "edges".';
  const nodes = value.nodes as unknown[];
  if (nodes.some((n) => !isObject(n) || typeof n.id !== "string" || !n.id)) return 'Give each node an "id".';
  const ids = new Set(nodes.map((n) => (n as { id: string }).id));
  const edges = value.edges as unknown[];
  return edges.some((e) => !isObject(e) || !ids.has(e.source as string) || !ids.has(e.target as string)) ? "Each edge must link two nodes that exist." : null;
}

function validateDrawing(value: unknown): string | null {
  if (!isObject(value) || !Array.isArray(value.elements)) return 'Needs an "elements" array.';
  return (value.elements as unknown[]).every((e) => isObject(e) && typeof e.id === "string" && typeof e.version === "number") ? null : 'Every element needs an "id" and a "version".';
}

export const DATA_BLOCKS = {
  chart: {
    lang: "vega-lite",
    initial: (): ChartData => ({
      $schema: "https://vega.github.io/schema/vega-lite/v6.json",
      data: {
        values: [
          { week: "Week 1", tasks: 4 },
          { week: "Week 2", tasks: 7 },
          { week: "Week 3", tasks: 6 },
          { week: "Week 4", tasks: 9 },
        ],
      },
      mark: "bar",
      encoding: { x: { field: "week", type: "nominal", sort: null }, y: { field: "tasks", type: "quantitative" } },
    }),
    validate: validateChart,
  } satisfies DataBlockSpec<ChartData>,
  graph: {
    lang: "graph",
    initial: (): GraphData => ({
      nodes: ["Question", "Source A", "Source B", "Finding", "Open issue"].map((label, i) => ({ id: `n${i}`, label })),
      edges: [
        [1, 0],
        [2, 0],
        [1, 3],
        [2, 3],
        [3, 4],
      ].map(([s, t]) => ({ source: `n${s}`, target: `n${t}` })),
    }),
    validate: validateGraph,
  } satisfies DataBlockSpec<GraphData>,
  excalidraw: {
    lang: "excalidraw",
    initial: (): DrawingData => ({ elements: [] }),
    validate: validateDrawing,
  } satisfies DataBlockSpec<DrawingData>,
};

export type DataBlockType = keyof typeof DATA_BLOCKS;
export const DATA_BLOCK_TYPES = Object.keys(DATA_BLOCKS) as DataBlockType[];

const BY_LANG = new Map(DATA_BLOCK_TYPES.map((type) => [DATA_BLOCKS[type].lang, type]));

export function dataBlockForLang(lang: string | null | undefined): DataBlockType | null {
  return (lang && BY_LANG.get(lang)) || null;
}

/** A fence's content as a block's data, or why it stays a code block. */
export function parseDataFence(type: DataBlockType, text: string): { data: unknown } | { problem: string } {
  let data: unknown;
  try {
    data = JSON.parse(text || "{}");
  } catch (err) {
    return { problem: `its JSON does not parse (${err instanceof Error ? err.message : String(err)})` };
  }
  const problem = DATA_BLOCKS[type].validate(data);
  return problem ? { problem } : { data };
}

/** The data block as its fence's content: pretty JSON, two spaces. */
export function dataFenceText(data: unknown): string {
  return JSON.stringify(data ?? {}, null, 2);
}

/**
 * Every data fence in a Markdown text that the canvas would show as a plain code block, with its first line. Fences
 * nest by length as in CommonMark: a fence closes on a line of at least as many of the same character.
 */
export function dataFenceProblems(markdown: string): Array<{ line: number; lang: string; problem: string }> {
  const out: Array<{ line: number; lang: string; problem: string }> = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let open: { marker: string; lang: string; line: number; body: string[] } | null = null;
  lines.forEach((text, i) => {
    if (open) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(text);
      if (close && close[1][0] === open.marker[0] && close[1].length >= open.marker.length) {
        const type = dataBlockForLang(open.lang);
        if (type) {
          const parsed = parseDataFence(type, open.body.join("\n"));
          if ("problem" in parsed) out.push({ line: open.line, lang: open.lang, problem: parsed.problem });
        }
        open = null;
      } else open.body.push(text);
      return;
    }
    const start = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(text);
    if (start) open = { marker: start[1], lang: start[2], line: i + 1, body: [] };
  });
  return out;
}
