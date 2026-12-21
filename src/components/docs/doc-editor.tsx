import type { UnifiedProvider } from "@platejs/yjs";
import { YjsPlugin } from "@platejs/yjs/react";
import type { Descendant } from "platejs";
import { Plate, PlateContent, usePlateEditor } from "platejs/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { CursorBox, RemoteCursorsPlugin } from "./editor/cursors.js";
import { DocContext } from "./editor/frame.js";
import { docPlugins } from "./editor/kit.js";
import { mergeBlocks } from "./merge.js";
import type { DocSession } from "./session.js";

// The Plate editor for one document body, bound to its room. The room owns
// the socket, so the provider handed to Plate only reports its state. Once the room has synced (or 2 s pass), `init`
// seeds the shared content from the file only if the room is empty; otherwise the editor takes what the room holds.

const SYNC_WAIT_MS = 2000;

/** Plate writes an empty paragraph as a zero-width space; on disk it is just a blank line. */
const tidy = (markdown: string) => markdown.replace(/\u200B/g, "").replace(/\n{3,}/g, "\n\n");

/** Blocks compare by content; ids, if any, are left out. */
const blockKey = (block: Descendant) => JSON.stringify(block, (k, v) => (k === "id" ? undefined : v));

function roomProvider(session: DocSession): UnifiedProvider {
  return {
    type: "hocuspocus",
    awareness: session.provider.awareness!,
    document: session.ydoc,
    get isConnected() {
      return session.provider.configuration.websocketProvider.status === "connected";
    },
    get isSynced() {
      return session.provider.isSynced;
    },
    connect() {},
    disconnect() {},
    destroy() {},
  };
}

function untilSynced(session: DocSession): Promise<void> {
  if (session.synced) return Promise.resolve();
  return new Promise((done) => {
    const finish = () => {
      clearTimeout(timer);
      session.provider.off("synced", finish);
      done();
    };
    const timer = setTimeout(finish, SYNC_WAIT_MS);
    session.provider.on("synced", finish);
  });
}

export function DocEditor({ session, label }: { session: DocSession; label: string }) {
  const editor = usePlateEditor(
    {
      plugins: [
        ...docPlugins,
        RemoteCursorsPlugin,
        YjsPlugin.configure({
          options: {
            ydoc: session.ydoc,
            awareness: session.provider.awareness!,
            providers: [roomProvider(session)],
            cursors: { data: { name: session.person.name, color: session.person.color } },
          },
        }),
      ],
      skipInitialization: true,
      nodeId: false,
    },
    [session],
  );
  const [ready, setReady] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const doc = useMemo(() => ({ workspaceId: session.workspaceId, path: session.path }), [session]);

  useEffect(() => {
    let live = true;
    let bound = false;
    const yjs = editor.getApi(YjsPlugin).yjs;
    const md = editor.api.markdown;
    const parse = (body: string): Descendant[] => (body.trim() ? md.deserialize(body) : []);
    void untilSynced(session).then(async () => {
      if (!live) return;
      await yjs.init({ id: session.room, autoConnect: false, value: () => parse(session.diskBody()) });
      if (!live) return yjs.destroy();
      bound = true;
      session.bind({
        body: () => tidy(md.serialize({ value: editor.children })),
        normalize: (body) => tidy(md.serialize({ value: parse(body) })),
        merge: (base, next) => {
          const ops = mergeBlocks<Descendant>(parse(base), parse(next), editor.children, blockKey);
          editor.tf.withoutSaving(() =>
            editor.tf.withoutNormalizing(() => {
              for (const op of ops) {
                if (op.type === "remove") editor.tf.removeNodes({ at: [op.at] });
                else editor.tf.insertNodes(op.blocks, { at: [op.at] });
              }
              if (editor.children.length === 0) editor.tf.insertNodes(editor.api.create.block(), { at: [0] });
            }),
          );
        },
      });
      setReady(true);
    });
    return () => {
      live = false;
      if (bound) yjs.destroy();
    };
  }, [editor, session]);

  if (!ready) return <div className="min-h-[112px]" aria-busy="true" />;
  return (
    <DocContext.Provider value={doc}>
      <CursorBox.Provider value={box}>
        <Plate editor={editor} onValueChange={session.changed}>
          <div ref={box} className="relative">
            <PlateContent
              aria-label={`Block editor for ${label}`}
              data-doc-editor
              autoFocus
              spellCheck
              placeholder="Type / for blocks"
              className="-ml-16 w-[calc(100%+4rem)] min-h-[112px] pt-1 pb-10 pl-16 text-lead leading-[1.6] text-foreground/85 outline-none [&_[data-slate-placeholder]]:!opacity-100 [&_[data-slate-placeholder]]:text-foreground/30"
            />
          </div>
        </Plate>
      </CursorBox.Provider>
    </DocContext.Provider>
  );
}
