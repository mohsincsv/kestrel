import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { ATTACHMENTS_DIR, isModelImage, MAX_ATTACHMENT_BYTES, mimeOf } from "../shared/attachments.js";
import type { MessageAttachment } from "../shared/types.js";

// The workspace's attachments folder. kestrel-api saves uploads here; the bridge turns
// the paths a turn names back into attachments, refusing anything outside this folder, and reads images for the model.

export class AttachmentError extends Error {}

const PATH_RE = /^\.kestrel\/attachments\/[\w.-]+\/[^/\\]+$/;

/** A file name safe on disk: the last path segment, control characters and separators gone, at most 120 characters. */
function safeName(raw: string): string {
  const name = basename(raw.replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f/:]/g, "")
    .replace(/^\.+/, "")
    .trim()
    .slice(-120);
  return name || "file";
}

/** True when `dir` and every folder between it and the workspace is a real folder inside the workspace (no link out). */
function insideWorkspace(root: string, dir: string): boolean {
  let at = dir;
  while (at.length > root.length) {
    if (lstatSync(at).isSymbolicLink()) return false;
    at = at.slice(0, at.lastIndexOf(sep));
  }
  const real = realpathSync(dir);
  const realRoot = realpathSync(root);
  return real === realRoot || real.startsWith(realRoot + sep);
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${randomBytes(2).toString("hex")}`;
}

export function saveAttachment(workspacePath: string, rawName: string, bytes: Buffer): MessageAttachment {
  if (!bytes.length) throw new AttachmentError("The file is empty");
  if (bytes.length > MAX_ATTACHMENT_BYTES) throw new AttachmentError("Files over 50 MB can't be attached");
  const name = safeName(rawName);
  const folder = join(workspacePath, ...ATTACHMENTS_DIR.split("/"), stamp());
  mkdirSync(folder, { recursive: true });
  if (!insideWorkspace(workspacePath, folder)) throw new AttachmentError("The attachments folder leads outside the workspace");
  writeFileSync(join(folder, name), bytes, { flag: "wx" });
  const path = `${ATTACHMENTS_DIR}/${basename(folder)}/${name}`;
  return { path, name, size: bytes.length, mime: mimeOf(name) };
}

/** A turn's `attachments`, parsed at the boundary: workspace paths under the attachments folder that hold a real file. */
export function resolveAttachments(workspacePath: string, raw: unknown): MessageAttachment[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 20 || !raw.every((p) => typeof p === "string")) throw new AttachmentError("attachments must be a list of at most 20 paths");
  return [...new Set(raw as string[])].map((path) => {
    if (!PATH_RE.test(path) || path.split("/").includes("..")) throw new AttachmentError(`Not an attachment path: ${path}`);
    const abs = join(workspacePath, ...path.split("/"));
    let stat;
    try {
      stat = lstatSync(abs);
    } catch {
      throw new AttachmentError(`Attachment not found: ${path}`);
    }
    if (!stat.isFile() || !insideWorkspace(workspacePath, join(abs, ".."))) throw new AttachmentError(`Not an attachment path: ${path}`);
    const name = basename(abs);
    return { path, name, size: stat.size, mime: mimeOf(name) };
  });
}

/** The attachments a model that takes images sees as pictures: pi's `ImageContent`. */
export function imageInputs(workspacePath: string, list: MessageAttachment[]): Array<{ type: "image"; data: string; mimeType: string }> {
  return list.filter(isModelImage).map((a) => ({ type: "image", data: readFileSync(join(workspacePath, ...a.path.split("/"))).toString("base64"), mimeType: a.mime }));
}
