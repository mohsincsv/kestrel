import { readFileSync, unwatchFile, watchFile } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { Hocuspocus } from "@hocuspocus/server";
import { WebSocketServer } from "ws";
import { parseDocRoom, type RoomMessage } from "../../shared/docs.js";
import { hashOf } from "../docs.js";
import { getWorkspace } from "../store.js";
import { resolveContainedFile } from "../workspaces.js";

// The collaboration hub.
// A Hocuspocus relay on /collab of the bridge's own HTTP server: rooms hold a document's Yjs state only while someone
// has it open and nothing is stored here, because the Markdown file is the document. While a room is open the hub
// watches its file and tells the room when the file changes on disk, so open pages pick up an agent's write.

const POLL_MS = Number(process.env.KESTREL_DOC_POLL_MS || 250);

/** Pages Kestrel serves: the API's port and the Vite dev server. A WebSocket has no CORS, so this is the only gate against another site's page opening a loopback socket. */
function allowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const url = new URL(origin);
    const ports = new Set([process.env.KESTREL_PORT || "4177", process.env.KESTREL_DEV_PORT || "5177"]);
    return (url.hostname === "127.0.0.1" || url.hostname === "localhost") && ports.has(url.port);
  } catch {
    return false;
  }
}

function roomFile(room: string): string | null {
  const parsed = parseDocRoom(room);
  const ws = parsed && getWorkspace(parsed.workspaceId);
  if (!parsed || !ws) return null;
  try {
    return resolveContainedFile(ws.path, parsed.path);
  } catch {
    return null;
  }
}

export interface CollabHub {
  /** Takes the upgrade when it is for /collab and answers true; false leaves the socket to the caller. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  /** Sends a stateless message to everyone in an open room; false when nobody has it open. */
  publish(room: string, message: RoomMessage): boolean;
  close(): Promise<void>;
}

export function createCollabHub(log: (line: string) => void = (l) => console.log(l)): CollabHub {
  const watched = new Map<string, () => void>();

  const send = (room: string, message: RoomMessage) => {
    const doc = hocuspocus.documents.get(room);
    if (!doc) return false;
    doc.broadcastStateless(JSON.stringify(message));
    return true;
  };

  const watch = (room: string) => {
    const file = roomFile(room);
    if (!file || watched.has(room)) return;
    const onChange = (cur: { mtimeMs: number; size: number }, prev: { mtimeMs: number; size: number }) => {
      if (cur.mtimeMs === prev.mtimeMs && cur.size === prev.size) return;
      let text = "";
      try {
        text = readFileSync(file, "utf8");
      } catch {
        // deleted: the empty text's hash tells clients it changed
      }
      send(room, { type: "disk", hash: hashOf(text) });
    };
    watchFile(file, { interval: POLL_MS }, onChange);
    watched.set(room, () => unwatchFile(file, onChange));
  };

  const unwatch = (room: string) => {
    watched.get(room)?.();
    watched.delete(room);
  };

  const hocuspocus = new Hocuspocus({
    quiet: true,
    unloadImmediately: true,
    async onConnect({ documentName }) {
      if (!roomFile(documentName)) throw new Error("unknown room");
    },
    async connected({ documentName }) {
      log(`[collab] joined ${documentName}`);
    },
    async afterLoadDocument({ documentName }) {
      watch(documentName);
    },
    async afterUnloadDocument({ documentName }) {
      unwatch(documentName);
    },
  });
  const wss = new WebSocketServer({ noServer: true });

  return {
    handleUpgrade(req, socket, head) {
      if (new URL(req.url ?? "/", "http://bridge").pathname !== "/collab") return false;
      if (!allowedOrigin(req.headers.origin)) {
        log(`[collab] refused a socket from ${req.headers.origin}`);
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return true;
      }
      wss.handleUpgrade(req, socket, head, (ws) => hocuspocus.handleConnection(ws, req));
      return true;
    },
    publish: send,
    async close() {
      for (const client of wss.clients) client.terminate();
      wss.close();
      for (const room of [...watched.keys()]) unwatch(room);
      await Promise.all([...hocuspocus.documents.values()].map((d) => d.destroy?.()));
    },
  };
}

/** The bridge's one hub; the `documents` tool publishes through it. */
export const collabHub = createCollabHub();
