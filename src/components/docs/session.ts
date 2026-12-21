import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { type DocFile, docRoom, type RoomMessage, splitEnvelope } from "../../../shared/docs.js";
import { docsApi } from "../../lib/docs-api.js";

// One open document: its collaboration room, who is leader, and the save loop. The file on disk is the document. The room's Yjs state holds the body (Plate's `content`) and the envelope
// (the Y.Map `page`, key `envelope`) while anyone has it open. Only the leader writes to disk: 900 ms after the last
// change, from the hash it last read or wrote, so a file someone else changed is merged instead of overwritten.

export type SaveState = "saved" | "dirty" | "saving" | "error";

export interface Person {
  id: string;
  name: string;
  color: string;
}

export interface DocSnapshot {
  connected: boolean;
  leader: boolean;
  save: SaveState;
  error: string | null;
  /** Agents that edited the document in the last few seconds. */
  agents: Array<{ id: string; name: string }>;
}

/** What the editor lends the session once it is bound: its body as Markdown, and a way to merge a new disk body in. */
export interface EditorBinding {
  body(): string;
  normalize(body: string): string;
  merge(baseBody: string, nextBody: string): void;
}

const SAVE_DELAY_MS = 900;
const AGENT_SHOWN_MS = 6000;

export function collabUrl(): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/collab`;
}

export class DocSession {
  readonly room: string;
  readonly ydoc = new Y.Doc();
  readonly provider: HocuspocusProvider;
  private readonly page: Y.Map<string>;
  private disk: DocFile;
  /** The document as this editor would write the disk text it last read or wrote; the page is dirty when it differs. */
  private baseline = "";
  /** The editor's body as Markdown, serialized only when the editor reports a change, never from a timer or a socket event. */
  private body = "";
  private editor: EditorBinding | null = null;
  private timer: number | undefined;
  private saving: Promise<void> | null = null;
  private saveAgain = false;
  /** A disk hash heard while a save was in flight; it may be that save's own echo, so it waits for the save's answer. */
  private pendingDisk: string | null = null;
  /** Bumped whenever `disk` changes, so a reload that raced a save drops its stale file. */
  private diskVersion = 0;
  private state: DocSnapshot = { connected: false, leader: true, save: "saved", error: null, agents: [] };
  private readonly agentsSeen = new Map<string, { name: string; at: number }>();
  private readonly listeners = new Set<() => void>();
  private readonly sweep: number;

  constructor(
    readonly workspaceId: string,
    readonly path: string,
    initial: DocFile,
    readonly person: Person,
  ) {
    this.room = docRoom(workspaceId, path);
    this.disk = initial;
    this.page = this.ydoc.getMap<string>("page");
    this.provider = new HocuspocusProvider({ url: collabUrl(), name: this.room, document: this.ydoc });
    this.provider.awareness?.setLocalStateField("user", { ...person, kind: "human" });
    this.provider.on("status", () => this.refresh());
    this.provider.on("synced", () => {
      if (this.page.get("envelope") === undefined) this.page.set("envelope", splitEnvelope(this.disk.content).envelope);
      this.refresh();
    });
    this.provider.awareness?.on("change", () => this.refresh());
    this.provider.on("stateless", ({ payload }: { payload: string }) => this.onMessage(payload));
    this.page.observe(() => this.changed());
    this.sweep = window.setInterval(() => this.refresh(), 1000);
  }

  get snapshot(): DocSnapshot {
    return this.state;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  get synced(): boolean {
    return this.provider.isSynced;
  }

  private get connected(): boolean {
    return this.provider.configuration.websocketProvider.status === "connected";
  }

  envelope(): string {
    return this.page.get("envelope") ?? splitEnvelope(this.disk.content).envelope;
  }

  subscribeEnvelope = (fn: () => void): (() => void) => {
    this.page.observe(fn);
    return () => this.page.unobserve(fn);
  };

  setEnvelope(envelope: string): void {
    if (envelope !== this.envelope()) this.page.set("envelope", envelope);
  }

  /** The body as it was on disk, for seeding an empty room. */
  diskBody(): string {
    return splitEnvelope(this.disk.content).body;
  }

  bind(editor: EditorBinding): void {
    this.editor = editor;
    this.body = editor.body();
    this.baseline = this.baselineFor(this.disk);
    this.changed();
  }

  /** The document as it would be saved now. */
  markdown(): string {
    const body = this.body.trimEnd();
    return `${this.envelope()}${body ? `${body}\n` : ""}`;
  }

  /** The file's text, or the text this editor would write for it when it serializes the file differently. */
  private baselineFor(file: DocFile): string {
    return this.markdown() === file.content ? file.content : this.normalized(file);
  }

  /** The disk text as this editor would write it, so opening a file never counts as a change. */
  private normalized(file: DocFile): string {
    if (!this.editor) return file.content;
    const { envelope, body } = splitEnvelope(file.content);
    const clean = this.editor.normalize(body).trimEnd();
    return `${envelope}${clean ? `${clean}\n` : ""}`;
  }

  private isDirty(): boolean {
    return this.editor !== null && this.markdown() !== this.baseline;
  }

  /** Called on every local or remote edit. */
  changed = (): void => {
    if (this.editor) this.body = this.editor.body();
    this.refresh();
    window.clearTimeout(this.timer);
    if (this.isDirty()) this.timer = window.setTimeout(() => void this.save(), SAVE_DELAY_MS);
  };

  /** Saves now if this client is the leader and something changed; saves never overlap. */
  save(): Promise<void> {
    window.clearTimeout(this.timer);
    if (this.saving) {
      this.saveAgain = true;
      return this.saving;
    }
    this.saving = (async () => {
      do {
        this.saveAgain = false;
        await this.saveOnce();
      } while (this.saveAgain);
    })().finally(() => {
      this.saving = null;
      this.checkDisk();
      this.refresh();
    });
    this.refresh();
    return this.saving;
  }

  private async saveOnce(): Promise<void> {
    if (!this.leader() || !this.isDirty()) return;
    try {
      const sent = this.markdown();
      const result = await docsApi.save(this.workspaceId, this.path, sent, this.disk.hash);
      if (result.ok) {
        this.disk = result.file;
        this.diskVersion++;
        this.baseline = sent;
        this.state = { ...this.state, error: null };
      } else {
        this.takeDisk(result.conflict);
        this.saveAgain = true;
      }
    } catch (err) {
      this.state = { ...this.state, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** The leader is the connected client with the lowest Yjs client id; a client that is not connected saves for itself. */
  leader(): boolean {
    if (!this.connected) return true;
    let lowest = Number.POSITIVE_INFINITY;
    this.provider.awareness?.getStates().forEach((s, id) => {
      if (s.user) lowest = Math.min(lowest, id);
    });
    return lowest === Number.POSITIVE_INFINITY || lowest === this.ydoc.clientID;
  }

  private onMessage(payload: string): void {
    let msg: RoomMessage;
    try {
      msg = JSON.parse(payload) as RoomMessage;
    } catch {
      return;
    }
    if (msg.type === "disk") {
      this.pendingDisk = msg.hash;
      this.checkDisk();
    }
    if (msg.type === "activity") {
      this.agentsSeen.set(msg.actor.id, { name: msg.actor.name, at: Date.now() });
      this.refresh();
    }
  }

  private checkDisk(): void {
    if (this.saving || this.pendingDisk === null) return;
    const hash = this.pendingDisk;
    this.pendingDisk = null;
    if (hash !== this.disk.hash) void this.reload();
  }

  private async reload(): Promise<void> {
    const version = this.diskVersion;
    try {
      const file = await docsApi.read(this.workspaceId, this.path);
      if (version !== this.diskVersion || this.saving) {
        this.pendingDisk = file.hash;
        this.checkDisk();
        return;
      }
      this.takeDisk(file);
      this.changed();
    } catch (err) {
      this.state = { ...this.state, error: err instanceof Error ? err.message : String(err) };
      this.refresh();
    }
  }

  /** A newer file from disk: the leader merges it into the room; everyone remembers it as the text to save from. */
  private takeDisk(file: DocFile): void {
    if (file.hash === this.disk.hash) return;
    const base = splitEnvelope(this.disk.content);
    const next = splitEnvelope(file.content);
    if (this.editor && this.leader() && this.normalized(file) !== this.markdown()) {
      if (next.envelope !== base.envelope) this.setEnvelope(next.envelope);
      this.editor.merge(base.body, next.body);
      this.body = this.editor.body();
    }
    this.disk = file;
    this.diskVersion++;
    if (this.editor) this.baseline = this.baselineFor(file);
  }

  private refresh(): void {
    const now = Date.now();
    for (const [id, a] of this.agentsSeen) if (now - a.at > AGENT_SHOWN_MS) this.agentsSeen.delete(id);
    const save: SaveState = this.saving ? "saving" : this.state.error ? "error" : this.isDirty() ? "dirty" : "saved";
    const next: DocSnapshot = {
      connected: this.connected,
      leader: this.leader(),
      save,
      error: this.state.error,
      agents: [...this.agentsSeen].map(([id, a]) => ({ id, name: a.name })),
    };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    for (const fn of this.listeners) fn();
  }

  /** Saves what is unsaved, then leaves the room. */
  async close(): Promise<void> {
    window.clearInterval(this.sweep);
    await this.save().catch(() => {});
    this.provider.destroy();
    this.ydoc.destroy();
  }
}
