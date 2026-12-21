import { BlockquoteRules, BoldRules, CodeRules, HeadingRules, HorizontalRuleRules, ItalicRules, StrikethroughRules } from "@platejs/basic-nodes";
import {
  BlockquotePlugin,
  BoldPlugin,
  CodePlugin,
  H1Plugin,
  H2Plugin,
  H3Plugin,
  HorizontalRulePlugin,
  ItalicPlugin,
  KbdPlugin,
  StrikethroughPlugin,
  SubscriptPlugin,
  SuperscriptPlugin,
  UnderlinePlugin,
} from "@platejs/basic-nodes/react";
import { CalloutPlugin } from "@platejs/callout/react";
import { CodeBlockRules } from "@platejs/code-block";
import { CodeBlockPlugin, CodeLinePlugin, CodeSyntaxPlugin } from "@platejs/code-block/react";
import { IndentPlugin } from "@platejs/indent/react";
import { LinkPlugin } from "@platejs/link/react";
import { BulletedListRules, OrderedListRules, TaskListRules } from "@platejs/list";
import { ListPlugin } from "@platejs/list/react";
import { convertChildrenDeserialize, convertNodesSerialize, defaultRules, MarkdownPlugin, type MdRules, parseAttributes, propsToAttributes, remarkMdx } from "@platejs/markdown";
import { EquationPlugin, InlineEquationPlugin } from "@platejs/math/react";
import { SlashInputPlugin, SlashPlugin } from "@platejs/slash-command/react";
import { TableCellHeaderPlugin, TableCellPlugin, TablePlugin, TableRowPlugin } from "@platejs/table/react";
import { createLowlight, common } from "lowlight";
import { KEYS, type TElement, TrailingBlockPlugin } from "platejs";
import { createPlatePlugin, ParagraphPlugin } from "platejs/react";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { DATA_BLOCK_TYPES, DATA_BLOCKS, dataBlockForLang, dataFenceText, parseDataFence } from "../../../../shared/doc-blocks.js";
import { CODE_DRAWING, CodeDrawingElement, CodeDrawingPlugin, type DrawingData, EquationElement, InlineEquationElement } from "./blocks.js";
import { ChartElement } from "./chart.js";
import { DrawingElement } from "./drawing.js";
import { GraphElement } from "./graph.js";
import { newToggleId, TocElement, TocPlugin, ToggleElement, TogglePlugin } from "./structure.js";
import { FloatingToolbarPlugin, KbdLeaf, LinkElement } from "./toolbar.js";
import {
  BlockList,
  BlockquoteElement,
  CalloutElement,
  CodeBlockElement,
  CodeLeaf,
  CodeLineElement,
  CodeSyntaxLeaf,
  H1Element,
  H2Element,
  H3Element,
  HrElement,
  ParagraphElement,
  TableCellElement,
  TableCellHeaderElement,
  TableElement,
  TableRowElement,
} from "./elements.js";
import { LOCAL_SLASH_OWNER, SlashInputElement } from "./slash.js";

// The canvas's plugins. On disk a document
// is GitHub-flavoured Markdown in its own dialect: `$$` math, ```mermaid fences for diagrams, ```vega-lite, ```graph
// and ```excalidraw fences holding a data block's JSON, and `<callout>`, `<toggle>`, `<indent>` and `<toc />` MDX tags.

type Mdast = { lang?: string; value?: string; attributes?: unknown[]; children?: unknown[] };

/** A node's own properties as MDX attributes, without `children`, `type`, `id` or the ones named. */
const ownProps = (node: TElement, omit: string[] = []) => Object.fromEntries(Object.entries(node).filter(([k]) => !["children", "id", "type", ...omit].includes(k)));

/** A flow MDX element whose one paragraph holds the node's inline content. */
const mdxFlow = (name: string, attributes: unknown, children: unknown) => ({ type: "mdxJsxFlowElement", name, attributes, children: [{ type: "paragraph", children }] });

/** An MDX element's children as one line of inline nodes (its paragraphs unwrapped). */
const inline = (nodes: Array<Record<string, unknown>>) => {
  const flat = nodes.flatMap((n) => (n.type === KEYS.p ? (n.children as Array<Record<string, unknown>>) : [n]));
  return flat.length ? flat : [{ text: "" }];
};

/** Each data block writes back as its fence: the block's language, its data as pretty JSON. */
const dataRules = Object.fromEntries(DATA_BLOCK_TYPES.map((type) => [type, { serialize: (node: TElement) => ({ type: "code", lang: DATA_BLOCKS[type].lang, value: dataFenceText(node.data) }) }]));

/** Plate's rule shape, loosely typed: each rule reads an mdast node into Plate nodes or writes one back. */
type Rule = { deserialize?: (node: any, deco: any, options: any) => unknown; serialize?: (node: any, options: any) => unknown };

const rules: Record<string, Rule> = {
  code_block: {
    deserialize: (node, deco, options) => {
      const { lang, value = "" } = node as Mdast;
      const type = dataBlockForLang(lang);
      if (type) {
        const parsed = parseDataFence(type, value);
        if ("data" in parsed) return { type, data: parsed.data, children: [{ text: "" }] };
      }
      if (lang === "mermaid") return { type: CODE_DRAWING, data: { drawingType: "Mermaid", code: value }, children: [{ text: "" }] };
      return defaultRules.code_block!.deserialize!(node, deco, options);
    },
  },
  [CODE_DRAWING]: {
    serialize: (node) => ({ type: "code", lang: "mermaid", value: ((node as { data?: DrawingData }).data?.code ?? "") as string }),
  },
  ...dataRules,
  callout: {
    serialize: (node, options) => ({ type: "mdxJsxFlowElement", name: "callout", attributes: propsToAttributes(ownProps(node as TElement)), children: convertNodesSerialize((node as TElement).children as never, options) }),
  },
  toggle: {
    deserialize: (node, deco, options) => ({ ...parseAttributes((node as Mdast).attributes as never), type: KEYS.toggle, id: newToggleId(), children: inline(convertChildrenDeserialize((node as Mdast).children as never, deco, options) as never) }),
    serialize: (node, options) => mdxFlow("toggle", propsToAttributes(ownProps(node as TElement)), convertNodesSerialize((node as TElement).children as never, options)),
  },
  indent: {
    deserialize: (node, deco, options) => {
      const { level, ...rest } = parseAttributes((node as Mdast).attributes as never) as { level?: string };
      return { ...rest, type: KEYS.p, [KEYS.indent]: Number(level) || 1, children: inline(convertChildrenDeserialize((node as Mdast).children as never, deco, options) as never) };
    },
  },
  p: {
    /** `<toggle>Line</toggle>` or `<indent>` written on one line parses as an inline element alone in a paragraph; read it as the block. */
    deserialize: (node, deco, options) => {
      const only = (node as Mdast).children?.length === 1 ? ((node as Mdast).children![0] as Mdast & { type?: string; name?: string }) : null;
      if (only?.type === "mdxJsxTextElement" && (only.name === "toggle" || only.name === "indent")) return rules[only.name].deserialize!(only, deco, options);
      return defaultRules.p!.deserialize!(node as never, deco, options);
    },
    serialize: (node, options) => {
      const n = node as TElement;
      if (!n[KEYS.indent] || n[KEYS.listType]) return defaultRules.p!.serialize!(node as never, options);
      return mdxFlow("indent", propsToAttributes({ ...ownProps(n, [KEYS.indent]), level: n[KEYS.indent] }), convertNodesSerialize(n.children as never, options));
    },
  },
  [KEYS.slashInput]: { serialize: () => ({ type: "text", value: "" }) },
};

const DataBlockPlugins = [
  createPlatePlugin({ key: "chart", node: { isElement: true, isVoid: true, component: ChartElement } }),
  createPlatePlugin({ key: "graph", node: { isElement: true, isVoid: true, component: GraphElement } }),
  createPlatePlugin({ key: KEYS.excalidraw, node: { isElement: true, isVoid: true, component: DrawingElement } }),
];

const listTargets = [...KEYS.heading, KEYS.p, KEYS.blockquote, KEYS.codeBlock, KEYS.toggle];

export const docPlugins = [
  ParagraphPlugin.withComponent(ParagraphElement),
  H1Plugin.configure({ inputRules: [HeadingRules.markdown()], node: { component: H1Element }, shortcuts: { toggle: { keys: "mod+alt+1" } } }),
  H2Plugin.configure({ inputRules: [HeadingRules.markdown()], node: { component: H2Element }, shortcuts: { toggle: { keys: "mod+alt+2" } } }),
  H3Plugin.configure({ inputRules: [HeadingRules.markdown()], node: { component: H3Element }, shortcuts: { toggle: { keys: "mod+alt+3" } } }),
  BlockquotePlugin.configure({ inputRules: [BlockquoteRules.markdown()], node: { component: BlockquoteElement } }),
  HorizontalRulePlugin.configure({ inputRules: [HorizontalRuleRules.markdown({ variant: "-" })], node: { component: HrElement } }),
  BoldPlugin.configure({ inputRules: [BoldRules.markdown({ variant: "*" })] }),
  ItalicPlugin.configure({ inputRules: [ItalicRules.markdown({ variant: "_" })] }),
  UnderlinePlugin,
  StrikethroughPlugin.configure({ inputRules: [StrikethroughRules.markdown()] }),
  CodePlugin.configure({ inputRules: [CodeRules.markdown()], node: { component: CodeLeaf }, shortcuts: { toggle: { keys: "mod+e" } } }),
  CodeBlockPlugin.configure({ inputRules: [CodeBlockRules.markdown({ on: "break" })], node: { component: CodeBlockElement }, options: { lowlight: createLowlight(common) } }),
  CodeLinePlugin.withComponent(CodeLineElement),
  CodeSyntaxPlugin.withComponent(CodeSyntaxLeaf),
  KbdPlugin.withComponent(KbdLeaf),
  SuperscriptPlugin.configure({ shortcuts: { toggle: { keys: "mod+period" } } }),
  SubscriptPlugin.configure({ shortcuts: { toggle: { keys: "mod+comma" } } }),
  LinkPlugin.withComponent(LinkElement),
  IndentPlugin.configure({ inject: { targetPlugins: listTargets } }),
  ListPlugin.configure({
    inputRules: [BulletedListRules.markdown({ variant: "-" }), OrderedListRules.markdown({ variant: "." }), TaskListRules.markdown({ checked: false })],
    inject: { targetPlugins: listTargets },
    render: { belowNodes: BlockList },
  }),
  TablePlugin.withComponent(TableElement),
  TableRowPlugin.withComponent(TableRowElement),
  TableCellPlugin.withComponent(TableCellElement),
  TableCellHeaderPlugin.withComponent(TableCellHeaderElement),
  CalloutPlugin.withComponent(CalloutElement),
  EquationPlugin.withComponent(EquationElement),
  InlineEquationPlugin.withComponent(InlineEquationElement),
  CodeDrawingPlugin.withComponent(CodeDrawingElement),
  ...DataBlockPlugins,
  TogglePlugin.withComponent(ToggleElement),
  TocPlugin.withComponent(TocElement),
  FloatingToolbarPlugin,
  SlashPlugin.configure({
    options: {
      triggerQuery: (editor) => !editor.api.some({ match: { type: editor.getType(KEYS.codeBlock) } }),
      createComboboxInput: () => ({ type: KEYS.slashInput, owner: LOCAL_SLASH_OWNER, children: [{ text: "" }] }),
    },
  }),
  SlashInputPlugin.withComponent(SlashInputElement),
  TrailingBlockPlugin.configure({ options: { type: KEYS.p } }),
  MarkdownPlugin.configure({ options: { remarkPlugins: [remarkGfm, remarkMath, remarkMdx], remarkStringifyOptions: { bullet: "-" }, rules: rules as unknown as MdRules } }),
];
