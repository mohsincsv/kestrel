import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dataFenceProblems } from "../../../shared/doc-blocks.js";
import { docRoom, docTitle } from "../../../shared/docs.js";
import { createDoc, listDocs, readDoc, saveDoc } from "../../docs.js";
import { leadName, readRoster } from "../../engine/crew.js";
import { collabHub } from "../collab.js";
import type { SessionHost } from "../host.js";
import { reply, stringEnum } from "./util.js";

// The `documents` tool: the owner's documents are Markdown files in the workspace,
// shown in Kestrel's document canvas. A write lands on disk; the collaboration hub sees the file change and every open
// page merges it in. agents could edit pages with plain file tools; Kestrel adds this
// tool so the lead can find, create and patch documents by title without guessing paths.

const ACTIONS = ["list", "read", "write", "patch"] as const;

function agentName(agentId: string): string {
  const roster = readRoster();
  if (agentId === roster.lead.id) return leadName();
  return roster.specialists.find((s) => s.id === agentId)?.name ?? agentId;
}

function need<T>(value: T | undefined, what: string, action: string): T {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) throw new Error(`\`${what}\` is required for ${action}.`);
  return value;
}

/** Data fences the canvas will show as plain code blocks, so the model can fix them. */
function fenceNote(markdown: string): string {
  const problems = dataFenceProblems(markdown);
  if (!problems.length) return "";
  return `\n\nThese blocks will show as plain code until fixed:\n${problems.map((p) => `- the \`${p.lang}\` fence on line ${p.line}: ${p.problem}`).join("\n")}`;
}

function lineCount(text: string): number {
  return text ? text.split("\n").length : 0;
}

export function documentsTool(host: SessionHost): ExtensionFactory {
  const { cwd: root, workspaceId, agentId } = host.record;

  const announce = (path: string) =>
    collabHub.publish(docRoom(workspaceId, path), { type: "activity", actor: { kind: "agent", id: agentId, name: agentName(agentId) }, action: "edited", at: Date.now() });

  return (pi) => {
    pi.registerTool(
      defineTool({
        name: "documents",
        label: "Documents",
        description: [
          "Read and write the owner's documents: Markdown files in this workspace that they open, read and edit in Kestrel's document canvas.",
          "`list` shows every document with its title and path, newest first. `read` returns one document's Markdown.",
          "`write` replaces a whole document; leave out `path` and give a `title` to create a new one (it starts with a `# Title` line).",
          "`patch` makes exact edits: each `find` must appear exactly once in the document and is replaced by its `replace`.",
          "Documents are GitHub-flavoured Markdown: `$$ ... $$` for TeX math, ```mermaid fences for diagrams, and `<callout icon=\"💡\">...</callout>` for a tinted note.",
          "Richer blocks are fences holding JSON, drawn live in the canvas:",
          "a chart is a ```vega-lite fence with one Vega-Lite spec that has a `mark` (inline `data.values`, or `data.url` with a CSV or JSON path relative to the document);",
          'a graph is a ```graph fence with `{"nodes": [{"id", "label"}], "edges": [{"source", "target"}]}`, every edge joining existing node ids;',
          'a drawing is an ```excalidraw fence with `{"elements": [...]}` in Excalidraw\'s format, each element with an `id` and a `version` (draw a diagram with a ```mermaid fence instead unless you need freehand shapes).',
          "A collapsible section is `<toggle>Summary</toggle>` followed by the hidden lines as `<indent level=\"1\">Hidden text</indent>`, and `<toc />` is a table of contents.",
          "A fence whose JSON does not fit shows as a plain code block; `write` and `patch` say so.",
        ].join(" "),
        parameters: Type.Object({
          action: stringEnum(ACTIONS),
          path: Type.Optional(Type.String({ description: "Workspace-relative path to a .md or .mdx file, as `list` shows it." })),
          title: Type.Optional(Type.String({ maxLength: 120, description: "For `write` without `path`: the new document's title." })),
          content: Type.Optional(Type.String({ description: "For `write`: the whole document as Markdown." })),
          edits: Type.Optional(
            Type.Array(Type.Object({ find: Type.String({ minLength: 1 }), replace: Type.String() }), { minItems: 1, maxItems: 50, description: "For `patch`: exact text to find and its replacement." }),
          ),
        }),
        async execute(_id, args) {
          if (args.action === "list") {
            const docs = listDocs(root);
            if (!docs.length) return reply("There are no documents in this workspace yet. Create one with `write`, a `title` and the `content`.");
            return reply(docs.map((d) => `- ${d.title} (\`${d.path}\`, updated ${d.updatedAt})`).join("\n"));
          }
          if (args.action === "read") {
            const doc = readDoc(root, need(args.path, "path", "read"));
            return reply(`${doc.path}, ${lineCount(doc.content)} lines:\n\n${doc.content}`);
          }
          if (args.action === "write") {
            const content = need(args.content, "content", "write");
            const doc = args.path
              ? (() => {
                  const saved = saveDoc(root, args.path, content);
                  if (!saved.ok) throw new Error("The document changed while saving. Read it again and retry.");
                  return saved.file;
                })()
              : createDoc(root, need(args.title, "title", "write without a path"), content.replace(/^#\s+[^\n]*\n+/, ""));
            const open = announce(doc.path);
            return reply(`Wrote "${docTitle(doc.content, doc.path)}" to \`${doc.path}\` (${lineCount(doc.content)} lines).${open ? " The owner has it open and sees the change." : ""}${fenceNote(doc.content)}`);
          }
          const path = need(args.path, "path", "patch");
          const edits = need(args.edits, "edits", "patch");
          const current = readDoc(root, path);
          let text = current.content;
          for (const [i, { find, replace }] of edits.entries()) {
            const at = text.indexOf(find);
            if (at === -1) throw new Error(`Edit ${i + 1}: its \`find\` text is not in ${path}. Read the document again and copy the text exactly.`);
            if (text.indexOf(find, at + find.length) !== -1) throw new Error(`Edit ${i + 1}: its \`find\` text appears more than once in ${path}. Include more of the surrounding text.`);
            text = text.slice(0, at) + replace + text.slice(at + find.length);
          }
          const saved = saveDoc(root, path, text, current.hash);
          if (!saved.ok) throw new Error(`${path} changed while you were editing it. Read it again and retry.`);
          const open = announce(path);
          return reply(`Patched \`${path}\` with ${edits.length} edit${edits.length === 1 ? "" : "s"}.${open ? " The owner has it open and sees the change." : ""}${fenceNote(text)}`);
        },
      }),
    );
  };
}
