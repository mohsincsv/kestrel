import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type DocFile, type DocSaveResult, type DocSummary, docPath, docTitle, PAGES_DIR, slugify } from "../shared/docs.js";
import { resolveContainedFile } from "./workspaces.js";

// Documents on disk: list, read, save with a conflict check, create. kestrel-api's
// routes and the bridge's `documents` tool both call these, so the file is the one place a document lives.

export class DocError extends Error {
  constructor(
    readonly status: 400 | 404 | 413,
    message: string,
  ) {
    super(message);
  }
}

/** Folders a workspace walk never enters. Hidden folders are skipped too, except `.kestrel/pages`. */
const SKIP = new Set(["node_modules", "dist", "build", "target", "__pycache__", "venv", ".venv"]);
const MAX_DOCS = 500;
const MAX_DEPTH = 8;
const MAX_BYTES = 2 * 1024 * 1024;
const HEAD_BYTES = 4096;

export const hashOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

function parsePath(raw: unknown): string {
  const path = typeof raw === "string" ? docPath(raw) : null;
  if (!path) throw new DocError(400, "A document path is a workspace-relative path to a .md or .mdx file, without .. segments.");
  return path;
}

function contained(root: string, path: string): string {
  try {
    return resolveContainedFile(root, path);
  } catch (err) {
    throw new DocError(400, err instanceof Error ? err.message : String(err));
  }
}

/** Titles by path, valid while the file's mtime and size are unchanged, so listing re-reads only files that moved. */
const titles = new Map<string, { stamp: string; title: string }>();

function titleOf(file: string, path: string, stamp: string): string {
  const hit = titles.get(file);
  if (hit?.stamp === stamp) return hit.title;
  const buf = Buffer.alloc(HEAD_BYTES);
  const fd = openSync(file, "r");
  let n = 0;
  try {
    n = readSync(fd, buf, 0, HEAD_BYTES, 0);
  } finally {
    closeSync(fd);
  }
  const title = docTitle(buf.subarray(0, n).toString("utf8"), path);
  titles.set(file, { stamp, title });
  return title;
}

/** Every Markdown file in the workspace, newest first (at most 500, at most 8 folders deep). */
export function listDocs(root: string): DocSummary[] {
  const found: DocSummary[] = [];
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > MAX_DEPTH || found.length >= MAX_DOCS) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (found.length >= MAX_DOCS) return;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        const hidden = childRel.split("/").some((seg) => seg.startsWith("."));
        const onPagesPath = PAGES_DIR.startsWith(`${childRel}/`) || childRel === PAGES_DIR || childRel.startsWith(`${PAGES_DIR}/`);
        if (SKIP.has(ent.name) || (hidden && !onPagesPath)) continue;
        walk(join(dir, ent.name), childRel, depth + 1);
      } else if (ent.isFile() && docPath(childRel)) {
        const file = join(dir, ent.name);
        try {
          const st = statSync(file);
          found.push({ path: childRel, title: titleOf(file, childRel, `${st.mtimeMs}:${st.size}`), updatedAt: st.mtime.toISOString() });
        } catch {
          // removed while listing
        }
      }
    }
  };
  walk(root, "", 0);
  return found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path));
}

export function readDoc(root: string, rawPath: unknown): DocFile {
  const path = parsePath(rawPath);
  const file = contained(root, path);
  if (!existsSync(file)) throw new DocError(404, `No document at ${path}.`);
  const st = statSync(file);
  if (!st.isFile()) throw new DocError(400, `${path} is not a file.`);
  if (st.size > MAX_BYTES) throw new DocError(413, `${path} is larger than 2 MB, too large to edit as a document.`);
  const content = readFileSync(file, "utf8");
  return { path, content, hash: hashOf(content), updatedAt: st.mtime.toISOString() };
}

/**
 * Writes the document, creating folders as needed. With `ifHash`, the save goes through only when the file on disk
 * still has that hash (a missing file counts as the empty text); otherwise it answers with the file as it is now.
 * The write is a temporary file renamed into place, so a reader never sees half a document.
 */
export function saveDoc(root: string, rawPath: unknown, content: string, ifHash?: string): DocSaveResult {
  const path = parsePath(rawPath);
  const file = contained(root, path);
  if (Buffer.byteLength(content) > MAX_BYTES) throw new DocError(413, "A document must be under 2 MB.");
  if (ifHash !== undefined) {
    const current = existsSync(file) ? readDoc(root, path) : null;
    if ((current?.hash ?? hashOf("")) !== ifHash) return { ok: false, conflict: current ?? { path, content: "", hash: hashOf(""), updatedAt: new Date(0).toISOString() } };
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
  return { ok: true, file: readDoc(root, path) };
}

/** A new document under `.kestrel/pages/`, named after its title (`untitled.md`, then `untitled-2.md`, ...). */
export function createDoc(root: string, title: string, body = ""): DocFile {
  const clean = title.replace(/[\r\n]+/g, " ").trim() || "Untitled";
  const base = slugify(clean);
  for (let n = 1; n < 1000; n++) {
    const path = `${PAGES_DIR}/${n === 1 ? base : `${base}-${n}`}.md`;
    if (existsSync(contained(root, path))) continue;
    const result = saveDoc(root, path, `# ${clean}\n\n${body.replace(/^\n+/, "")}`, hashOf(""));
    if (result.ok) return result.file;
  }
  throw new DocError(400, `Could not find a free file name for "${clean}".`);
}
