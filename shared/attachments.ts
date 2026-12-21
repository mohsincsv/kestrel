import type { MessageAttachment } from "./types.js";

// Files the owner attaches in the composer. Each is copied into the workspace, so
// either engine's agent opens it with its own tools; the message tells the model where they are with one note, and
// images also go to a model that takes images as image input.

export const ATTACHMENTS_DIR = ".kestrel/attachments";

/** The most one attachment may weigh (an image limit; other files have none because they are never copied). */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/** The image types every provider pi talks to accepts as image input; anything else is re-encoded in the browser first. */
export const MODEL_IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

const OTHER_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  html: "text/html",
  svg: "image/svg+xml",
  zip: "application/zip",
};

const extOf = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";

export function mimeOf(name: string): string {
  const ext = extOf(name);
  return MODEL_IMAGE_TYPES[ext] ?? OTHER_TYPES[ext] ?? "application/octet-stream";
}

export const isModelImage = (a: Pick<MessageAttachment, "mime">) => Object.values(MODEL_IMAGE_TYPES).includes(a.mime);

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** The chip's second line"PDF · 1.2 MB". */
export function attachmentMeta(a: MessageAttachment): string {
  const kind = extOf(a.name).toUpperCase() || "File";
  return `${kind} · ${formatBytes(a.size)}`;
}

/** What the model reads after the owner's words: where each file now is. */
export function attachmentNote(list: MessageAttachment[]): string {
  if (!list.length) return "";
  const lines = list.map((a) => `- ${a.path} (${a.mime}, ${formatBytes(a.size)})`);
  return [`The owner attached ${list.length === 1 ? "a file" : `${list.length} files`}, copied into the workspace:`, ...lines].join("\n");
}

export function withAttachmentNote(text: string, list: MessageAttachment[]): string {
  const note = attachmentNote(list);
  return [text.trim(), note].filter(Boolean).join("\n\n");
}
