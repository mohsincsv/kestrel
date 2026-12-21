import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { docTitle, envelopeWithTitle } from "../../../shared/docs.js";
import { docsApi } from "../../lib/docs-api.js";
import { cn } from "../../lib/utils.js";
import { useActiveWorkspace } from "../../store/app.js";
import { useDocs } from "../../store/docs.js";
import { ActorAvatar } from "../channels/people.js";
import { Icon } from "../ui/icon.js";
import { DocEditor } from "./doc-editor.js";
import { DocSession, type Person, type SaveState } from "./session.js";

// A document open in the canvas: the title box above the block editor, inside
// the 820 px article, with the save state and any agent editing it in the corner.

let me: Promise<Person> | null = null;
function person(): Promise<Person> {
  me ??= fetch("/api/config")
    .then((r) => r.json() as Promise<{ ownerName?: string }>)
    .catch(() => ({ ownerName: undefined }))
    .then((c) => ({ id: "owner", name: c.ownerName || "You", color: "#6d8fd4" }));
  return me;
}

const SAVE_LABEL: Record<SaveState, string> = { saved: "Saved", dirty: "Unsaved", saving: "Saving…", error: "Not saved" };

function TitleBox({ session, onTitle }: { session: DocSession; onTitle: (t: string) => void }) {
  const envelope = useSyncExternalStore(session.subscribeEnvelope, () => session.envelope());
  const title = docTitle(envelope, session.path);
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) {
      el.style.height = "0px";
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [title]);
  useEffect(() => onTitle(title), [title, onTitle]);
  return (
    <textarea
      ref={ref}
      rows={1}
      value={title === "Untitled" && !/^#\s/m.test(envelope) ? "" : title}
      aria-label="Page title"
      placeholder="Untitled"
      onChange={(e) => session.setEnvelope(envelopeWithTitle(session.envelope(), e.target.value.replace(/[\r\n]+/g, " ")))}
      onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
      className="k-display block w-full resize-none overflow-hidden bg-transparent leading-[1.2] text-foreground outline-none placeholder:text-foreground/20"
    />
  );
}

function StatusCorner({ session }: { session: DocSession }) {
  const snap = useSyncExternalStore(session.subscribe, () => session.snapshot);
  return (
    <div className="pointer-events-none absolute right-4 top-3 z-10 flex items-center gap-2" data-doc-status={snap.save}>
      {snap.agents.map((a) => (
        <span key={a.id} data-doc-agent={a.id} className="k-plate-soft flex h-7 items-center gap-1.5 rounded-full pl-1 pr-2.5 text-note text-foreground/80 animate-pop-in">
          <ActorAvatar kind="agent" id={a.id} name={a.name} size={20} />
          {a.name} edited this
        </span>
      ))}
      <span
        title={snap.error ?? undefined}
        className={cn(
          "flex h-7 items-center gap-1.5 rounded-full px-2.5 text-note tabular-nums",
          snap.save === "error" ? "text-fault-ink" : "text-muted-foreground",
          !snap.connected && snap.save === "saved" && "text-frontier-ink",
        )}
      >
        {snap.save === "saving" && <Icon name="loader-2" className="size-3.5 animate-spin" />}
        {!snap.connected && snap.save === "saved" ? "Offline, saving here" : SAVE_LABEL[snap.save]}
      </span>
    </div>
  );
}

export function DocPage({ path }: { path: string }) {
  const wsId = useActiveWorkspace()?.id;
  const setLiveTitle = useDocs((s) => s.setLiveTitle);
  const [session, setSession] = useState<DocSession | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!wsId) return;
    let live = true;
    let opened: DocSession | null = null;
    setError(null);
    void Promise.all([docsApi.read(wsId, path), person()]).then(
      ([file, me]) => {
        if (!live) return;
        opened = new DocSession(wsId, path, file, me);
        setSession(opened);
      },
      (err: unknown) => live && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      live = false;
      setSession(null);
      void opened?.close().then(() => useDocs.getState().refresh(wsId).catch(() => {}));
    };
  }, [wsId, path]);

  useEffect(() => {
    if (!session) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void session.save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [session]);

  return (
    <div className="relative h-full" data-doc-page={path}>
      {session && <StatusCorner session={session} />}
      <div className="@container h-full overflow-y-auto">
        <article className="mx-auto w-full max-w-[820px] px-4 pb-24 pt-8 @min-[40rem]:px-8 @min-[40rem]:pt-16 @5xl:pt-20">
          {error ? (
            <div role="alert" className="flex items-start gap-2 rounded-plate border border-fault/25 bg-fault/[0.06] px-3 py-2 text-note text-fault-ink">
              <Icon name="circle-alert" size={15} weight="fill" className="mt-0.5 shrink-0" />
              <span>This document could not be opened: {error}</span>
            </div>
          ) : session ? (
            <>
              <div className="mb-8">
                <TitleBox session={session} onTitle={(t) => setLiveTitle(path, t)} />
              </div>
              <DocEditor session={session} label={path} />
            </>
          ) : (
            <div className="min-h-[160px]" aria-busy="true" />
          )}
        </article>
      </div>
    </div>
  );
}
