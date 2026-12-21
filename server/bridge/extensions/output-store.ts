import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { KESTREL_HOME } from "../../engine/crew.js";
import type { SessionHost } from "../host.js";

// Tool output store: a result too big to keep in context is saved to disk
// and the model sees a preview plus a handle it can open from Python as outputs["out_…"].

const INLINE_LIMIT = 8 * 1024;
const PREVIEW_CHARS = 1200;
/** The owner's answers are the whole point of the call, so they always stay inline. */
const KEEP_INLINE = new Set(["ask_user"]);

/** Saved results for every session in a workspace; the kernel's `outputs` mapping reads it via KESTREL_OUTPUTS_DIR. */
export function outputsDir(workspaceId: string): string {
  return join(KESTREL_HOME, "sessions", workspaceId, ".kernel-state", "outputs");
}

/** Writes one saved output and returns its id. The payload goes first: the kernel lists .json files, so a listed id always has its text. */
export function saveOutput(workspaceId: string, text: string, meta: { tool: string; input: unknown; session_id: string; run_id?: string }): string {
  const id = `out_${randomBytes(10).toString("hex")}`;
  const dir = outputsDir(workspaceId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.txt`), text);
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, ...meta, created_at: new Date().toISOString() }, null, 2));
  return id;
}

function human(bytes: number): string {
  if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function outputStore(host: SessionHost): ExtensionFactory {
  return (pi) => {
    pi.on("tool_result", (event) => {
      if (KEEP_INLINE.has(event.toolName)) return;
      const text = event.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
      const bytes = Buffer.byteLength(text);
      if (bytes <= INLINE_LIMIT) return;
      const id = saveOutput(host.record.workspaceId, text, { tool: event.toolName, input: event.input, session_id: host.record.id });
      const marker = `[Saved as outputs["${id}"] · ${event.toolName} · ${human(bytes)} · ${text.split("\n").length} lines]`;
      return { content: [{ type: "text" as const, text: `${text.slice(0, PREVIEW_CHARS)}\n…\n${marker}` }, ...event.content.filter((c) => c.type !== "text")] };
    });
  };
}
