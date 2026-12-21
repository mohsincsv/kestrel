// The document model shared by kestrel-api, kestrel-bridge and the UI.
//
// A document is a Markdown file in a workspace, named by its workspace-relative POSIX path. Its text is an envelope
// (YAML frontmatter, then the leading `# Title` line) followed by a body; the title box edits the envelope and the
// editor edits the body. While anyone has it open, its editor state lives in a
// collaboration room named after the path; the file on disk stays the source of truth.

export interface DocSummary {
  path: string;
  title: string;
  updatedAt: string;
}

export interface DocFile {
  path: string;
  content: string;
  /** Short content hash: a save sends the hash it started from, and a different file on disk is a conflict. */
  hash: string;
  updatedAt: string;
}

/** A save refused because the file changed underneath it carries the file as it is now. */
export type DocSaveResult = { ok: true; file: DocFile } | { ok: false; conflict: DocFile };

/** Stateless messages in a document's room, as JSON. Only the hub sends them. */
export type RoomMessage =
  /** The file changed on disk; clients whose last-read hash differs reload it. */
  | { type: "disk"; hash: string }
  /** An agent touched the document through the `documents` tool. */
  | { type: "activity"; actor: { kind: "agent"; id: string; name: string }; action: "edited"; at: number };

export const PAGES_DIR = ".kestrel/pages";
const DOC_EXT = /\.mdx?$/i;
const MAX_PATH = 512;

/** The path as a document path (forward slashes, no empty, `.` or `..` segment, `.md` or `.mdx`), or null. */
export function docPath(raw: string): string | null {
  const path = raw.trim().replace(/\\/g, "/");
  if (!path || path.length > MAX_PATH || path.startsWith("/") || !DOC_EXT.test(path)) return null;
  const parts = path.split("/");
  return parts.some((p) => !p || p === "." || p === "..") ? null : path;
}

/** The room name for a file (`fileRoom`): `file:<workspace id, URI-encoded>:<path>`. */
export function docRoom(workspaceId: string, path: string): string {
  return `file:${encodeURIComponent(workspaceId)}:${path}`;
}

export function parseDocRoom(room: string): { workspaceId: string; path: string } | null {
  const m = /^file:([^:]+):(.+)$/.exec(room);
  if (!m) return null;
  const path = docPath(m[2]);
  if (!path) return null;
  try {
    return { workspaceId: decodeURIComponent(m[1]), path };
  } catch {
    return null;
  }
}

const FRONTMATTER = /^---\n[\s\S]*?\n---(?:\n|$)/;
const TITLE_LINE = /^#\s+[^\n]+(?:\n|$)(?:\n)?/;

/** Splits a document into its envelope (frontmatter, then a leading `# ` line and one blank line) and its body. */
export function splitEnvelope(markdown: string): { envelope: string; body: string } {
  const text = markdown.replace(/\r\n/g, "\n");
  let envelope = FRONTMATTER.exec(text)?.[0] ?? "";
  let body = text.slice(envelope.length);
  const title = TITLE_LINE.exec(body)?.[0];
  if (title) {
    envelope += title;
    body = body.slice(title.length);
  }
  return { envelope, body };
}

/** The file name as a title: `release-notes.md` reads "Release notes". */
export function titleFromPath(path: string): string {
  const name = (path.split("/").pop() ?? "").replace(DOC_EXT, "").replace(/[-_]+/g, " ").trim();
  return name ? name[0].toUpperCase() + name.slice(1) : "Untitled";
}

/** The envelope's `# ` line, else the frontmatter `title:`, else the file name. */
export function docTitle(markdown: string, path: string): string {
  const { envelope } = splitEnvelope(markdown);
  const heading = /^#\s+(.+)$/m.exec(envelope.replace(FRONTMATTER, ""))?.[1]?.trim();
  if (heading) return heading;
  const front = /^title:\s*(.+)$/m.exec(FRONTMATTER.exec(envelope)?.[0] ?? "")?.[1]?.trim().replace(/^["']|["']$/g, "");
  return front || titleFromPath(path);
}

/** The envelope with its `# ` line set to `title` (added after any frontmatter when it has none). */
export function envelopeWithTitle(envelope: string, title: string): string {
  const clean = title.replace(/[\r\n]+/g, " ").trim() || "Untitled";
  const front = FRONTMATTER.exec(envelope)?.[0] ?? "";
  return `${front}# ${clean}\n\n`;
}

/** A file name for a new document: lower-case words joined by dashes, at most 60 characters. */
export function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60)
      .replace(/-+$/, "") || "untitled"
  );
}
