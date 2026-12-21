import { useCallback, useEffect, useRef, useState } from "react";
import { attachmentMeta, formatBytes, isModelImage, MAX_ATTACHMENT_BYTES } from "../../../shared/attachments.js";
import type { MessageAttachment } from "../../../shared/types.js";
import { looksLikeImage, prepareImage } from "../../lib/attach-image.js";
import { api } from "../../lib/api.js";
import { cn } from "../../lib/utils.js";
import { Icon } from "../ui/icon.js";

// Attachments in the composer and on sent messages. A file is uploaded the moment it is picked, dropped or pasted, so sending only names workspace paths.

export interface PendingFile {
  key: string;
  name: string;
  size: number;
  image: boolean;
  /** An object URL for an image's thumbnail while it sits in the composer. */
  preview?: string;
  resized?: boolean;
  status: "uploading" | "ready" | "failed";
  attachment?: MessageAttachment;
  error?: string;
}

let keys = 0;

export function useAttachments(workspaceId: string | null) {
  const [files, setFiles] = useState<PendingFile[]>([]);
  const live = useRef(files);
  live.current = files;
  useEffect(() => () => live.current.forEach((f) => f.preview && URL.revokeObjectURL(f.preview)), []);

  const patch = (key: string, fields: Partial<PendingFile>) => setFiles((all) => all.map((f) => (f.key === key ? { ...f, ...fields } : f)));

  const attach = useCallback(
    (picked: File[]) => {
      for (const file of picked) {
        const key = `att-${++keys}`;
        const image = looksLikeImage(file);
        setFiles((all) => [...all, { key, name: file.name, size: file.size, image, status: "uploading" }]);
        void (async () => {
          try {
            if (!workspaceId) throw new Error("Open a workspace first");
            if (file.size > MAX_ATTACHMENT_BYTES) throw new Error("Over 50 MB");
            const prepared = image ? await prepareImage(file) : null;
            const blob = prepared?.blob ?? file;
            const name = prepared?.name ?? file.name;
            if (prepared) patch(key, { name, size: blob.size, resized: prepared.resized, preview: URL.createObjectURL(blob) });
            const { attachment } = await api.uploadAttachment(workspaceId, blob, name);
            patch(key, { status: "ready", attachment });
          } catch (err) {
            patch(key, { status: "failed", error: err instanceof Error ? err.message : String(err) });
          }
        })();
      }
    },
    [workspaceId],
  );

  const remove = useCallback((key: string) => {
    setFiles((all) => {
      const gone = all.find((f) => f.key === key);
      if (gone?.preview) URL.revokeObjectURL(gone.preview);
      return all.filter((f) => f.key !== key);
    });
  }, []);

  const clear = useCallback(() => {
    setFiles((all) => {
      all.forEach((f) => f.preview && URL.revokeObjectURL(f.preview));
      return [];
    });
  }, []);

  const ready = files.filter((f) => f.status === "ready" && f.attachment).map((f) => f.attachment!);
  return { files, ready, uploading: files.some((f) => f.status === "uploading"), attach, remove, clear };
}

function RemoveButton({ name, onRemove }: { name: string; onRemove: () => void }) {
  return (
    <button
      type="button"
      aria-label={`Remove ${name}`}
      title="Remove"
      onClick={onRemove}
      className="k-keycap absolute -right-1.5 -top-1.5 flex size-[18px] items-center justify-center rounded-full text-muted-foreground opacity-0 transition-[opacity,color,border-color] duration-150 ease-out-soft hover:border-border-strong hover:text-foreground focus-visible:opacity-100 group-hover/file:opacity-100 group-hover/img:opacity-100"
    >
      <Icon name="x" weight="bold" size={10} />
    </button>
  );
}

export function FileChip({ name, meta, state, onRemove }: { name: string; meta: string; state?: PendingFile["status"]; onRemove?: () => void }) {
  return (
    <div className="k-wash group/file relative flex h-14 max-w-[240px] animate-pop-in items-center gap-2.5 rounded-plate pl-2 pr-3.5" data-attachment-chip={name} data-status={state}>
      <span className="k-recess-soft flex size-9 shrink-0 items-center justify-center rounded-keycap text-muted-foreground">
        <Icon name={state === "uploading" ? "loader-2" : state === "failed" ? "x" : "file-text"} size={16} className={cn(state === "uploading" && "animate-spin", state === "failed" && "text-fault-ink")} />
      </span>
      <span className="min-w-0">
        <span className="block truncate text-note font-medium leading-4 text-foreground">{name}</span>
        <span className={cn("mt-0.5 block truncate text-micro leading-4", state === "failed" ? "text-fault-ink" : "text-muted-foreground")}>{meta}</span>
      </span>
      {onRemove && <RemoveButton name={name} onRemove={onRemove} />}
    </div>
  );
}

function Thumb({ src, name, size, onRemove, state }: { src: string; name: string; size: "composer" | "message"; onRemove?: () => void; state?: PendingFile["status"] }) {
  return (
    <div className="group/img relative animate-pop-in" data-attachment-image={name} data-status={state}>
      <img src={src} alt={name} title={name} className={cn("rounded-plate border border-border object-cover", size === "composer" ? "h-14 w-14" : "h-16 w-16", state === "uploading" && "opacity-60")} />
      {state === "uploading" && <Icon name="loader-2" size={16} className="absolute inset-0 m-auto animate-spin text-foreground/70" />}
      {onRemove && <RemoveButton name={name} onRemove={onRemove} />}
    </div>
  );
}

/** The strip above the textarea, and one line when the chat's model will not see pictures. */
export function AttachmentStrip({ files, onRemove, notice }: { files: PendingFile[]; onRemove: (key: string) => void; notice: string | null }) {
  if (!files.length) return null;
  return (
    <div className="px-4 pt-3" data-attachment-strip>
      <div className="flex flex-wrap gap-2">
        {files.map((f) =>
          f.preview && f.status !== "failed" ? (
            <Thumb key={f.key} src={f.preview} name={f.name} size="composer" state={f.status} onRemove={() => onRemove(f.key)} />
          ) : (
            <FileChip
              key={f.key}
              name={f.name}
              state={f.status}
              meta={f.status === "failed" ? `Couldn't attach: ${f.error}` : f.attachment ? attachmentMeta(f.attachment) : formatBytes(f.size)}
              onRemove={() => onRemove(f.key)}
            />
          ),
        )}
      </div>
      {notice && (
        <p role="status" className="mt-2 flex items-start gap-2 text-note leading-4 text-muted-foreground" data-attachment-notice>
          <Icon name="image" size={13} className="mt-px shrink-0" />
          {notice}
        </p>
      )}
    </div>
  );
}

/** A sent message's attachments, above its bubble: images as thumbnails, other files as chips. */
export function MessageAttachments({ attachments, workspaceId }: { attachments: MessageAttachment[]; workspaceId?: string | null }) {
  return (
    <div className="mb-1.5 flex max-w-[85%] flex-wrap justify-end gap-1.5" data-message-attachments>
      {attachments.map((a) =>
        workspaceId && isModelImage(a) ? (
          <Thumb key={a.path} name={a.name} size="message" src={`/api/workspaces/${encodeURIComponent(workspaceId)}/attachments/file?path=${encodeURIComponent(a.path)}`} />
        ) : (
          <FileChip key={a.path} name={a.name} meta={attachmentMeta(a)} />
        ),
      )}
    </div>
  );
}
