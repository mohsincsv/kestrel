import { create } from "zustand";
import { toast } from "sonner";
import type {
  AgentPersona,
  AskUserAnswer,
  ChatEngineId,
  ChatMessage,
  ChatSession,
  ChatSummary,
  ClaudeAuthStatus,
  EffortLevel,
  MessageAttachment,
  ModelTier,
  PermissionMode,
  StreamEvent,
  Workspace,
} from "../../shared/types.js";
import { api } from "../lib/api.js";
import { playAlert, playSound } from "../lib/sound.js";
import { applyStreamEvent } from "../lib/stream.js";

const LS_WORKSPACE = "kestrel:activeWorkspace";
const LS_COMPOSER = "kestrel:composerDefaults";

export interface ComposerDefaults {
  modelTier: ModelTier;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  /** The last permission mode other than plan, which the mode picker's Act goes back to. */
  autonomy: PermissionMode;
}

function loadComposerDefaults(): ComposerDefaults {
  try {
    const raw = localStorage.getItem(LS_COMPOSER);
    if (raw) return { ...FALLBACK_DEFAULTS, ...(JSON.parse(raw) as Partial<ComposerDefaults>) };
  } catch {
    // ignore
  }
  return FALLBACK_DEFAULTS;
}
const FALLBACK_DEFAULTS: ComposerDefaults = {
  modelTier: "balanced",
  effort: "high",
  permissionMode: "acceptEdits",
  autonomy: "acceptEdits",
};

/** The workbench's own list views, each one tab. Programs is the home view and has no tab key. */
export const SURFACES = ["runs", "gates", "notebooks", "feed", "budget"] as const;
export type Surface = (typeof SURFACES)[number];

export type View =
  /** Programs, the workbench's home. */
  | { kind: "home" }
  | { kind: "program"; programId: string }
  | { kind: "swarm-run"; runId: string }
  | { kind: Surface }
  | { kind: "chat"; chatId: string }
  | { kind: "channel"; channelId: string }
  | { kind: "issues" }
  | { kind: "settings"; section?: string }
  /** A specialist's or task's session, read-only. */
  | { kind: "run"; sessionId: string }
  /** A document in the canvas, by workspace-relative path. */
  | { kind: "doc"; path: string }
  /** A crew agent's profile, where its Heartbeat tab lives. */
  | { kind: "agent"; agentId: string };

/** Work-area tabs hold chat ids and `channel:<id>` keys . */
export const channelTabKey = (channelId: string) => `channel:${channelId}`;
export const runTabKey = (sessionId: string) => `run:${sessionId}`;
export const docTabKey = (path: string) => `doc:${path}`;
export const agentTabKey = (agentId: string) => `agent:${agentId}`;
export const surfaceTabKey = (surface: Surface) => `surface:${surface}`;
export const programTabKey = (programId: string) => `program:${programId}`;
export const swarmRunTabKey = (runId: string) => `swarm-run:${runId}`;

export function tabView(key: string): View {
  if (key.startsWith("surface:")) {
    const surface = SURFACES.find((s) => s === key.slice("surface:".length));
    return surface ? { kind: surface } : { kind: "home" };
  }
  if (key.startsWith("program:")) return { kind: "program", programId: key.slice("program:".length) };
  if (key.startsWith("swarm-run:")) return { kind: "swarm-run", runId: key.slice("swarm-run:".length) };
  if (key.startsWith("run:")) return { kind: "run", sessionId: key.slice("run:".length) };
  if (key.startsWith("doc:")) return { kind: "doc", path: key.slice("doc:".length) };
  if (key.startsWith("agent:")) return { kind: "agent", agentId: key.slice("agent:".length) };
  return key.startsWith("channel:") ? { kind: "channel", channelId: key.slice("channel:".length) } : { kind: "chat", chatId: key };
}

export function viewTabKey(v: View): string | null {
  if (v.kind === "program") return programTabKey(v.programId);
  if (v.kind === "swarm-run") return swarmRunTabKey(v.runId);
  if ((SURFACES as readonly string[]).includes(v.kind)) return surfaceTabKey(v.kind as Surface);
  if (v.kind === "run") return runTabKey(v.sessionId);
  if (v.kind === "doc") return docTabKey(v.path);
  if (v.kind === "agent") return agentTabKey(v.agentId);
  return v.kind === "chat" ? v.chatId : v.kind === "channel" ? channelTabKey(v.channelId) : null;
}

interface AppState {
  ready: boolean;
  auth: ClaudeAuthStatus | null;
  agents: AgentPersona[];
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  chatList: Record<string, ChatSummary[]>;
  chats: Record<string, ChatSession>;
  /** Live per-chat status line from the CLI ("requesting", "compacting", ...). */
  liveStatus: Record<string, string | undefined>;
  runStartedAt: Record<string, number | undefined>;
  view: View;
  composerDefaults: ComposerDefaults;
  sidebarCollapsed: boolean;
  paletteOpen: boolean;
  folderPickerOpen: boolean;
  /** Follow-ups typed while a run is going; sent together when it ends. */
  queued: Record<string, string[]>;
  /** Open tabs per workspace : chat ids and `channel:<id>` keys. */
  tabs: Record<string, string[]>;

  init(): Promise<void>;
  queue(chatId: string, text: string): void;
  recallQueued(chatId: string): string | null;
  closeTab(key: string): void;
  openTab(key: string): void;
  openChannel(channelId: string): void;
  /** Opens a crew run's session as a work-area tab. */
  openRun(sessionId: string): void;
  /** Opens a document as a work-area tab. */
  openDoc(path: string): void;
  /** Opens a crew agent's profile as a work-area tab. */
  openAgent(agentId: string): void;
  /** Opens one of the workbench's list views, a program, or a swarm run as a work-area tab. */
  openView(view: Exclude<View, { kind: "home" }>): void;
  refreshAuth(): Promise<void>;
  setView(v: View): void;
  setSidebarCollapsed(v: boolean): void;
  setPaletteOpen(v: boolean): void;
  setFolderPickerOpen(v: boolean): void;
  selectWorkspace(id: string): Promise<void>;
  addWorkspace(path: string): Promise<void>;
  removeWorkspace(id: string): Promise<void>;
  refreshChatList(workspaceId?: string): Promise<void>;
  openChat(chatId: string): Promise<void>;
  newChat(): Promise<string | null>;
  deleteChat(chatId: string): Promise<void>;
  renameChat(chatId: string, title: string): Promise<void>;
  /** A chat's tier, effort or permissions also become the composer defaults. Its engine does not: new chats start on the default engine in Settings → Providers. */
  updateChatSettings(chatId: string, patch: Partial<ComposerDefaults & { engine: ChatEngineId }>): Promise<void>;
  send(chatId: string, prompt: string, attachments?: MessageAttachment[]): Promise<void>;
  answer(chatId: string, answers: AskUserAnswer[]): Promise<void>;
  abort(chatId: string): Promise<void>;
}

const subscriptions = new Map<string, () => void>();

const LS_TABS = "kestrel:tabs";
function loadTabs(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(LS_TABS);
    if (raw) return JSON.parse(raw) as Record<string, string[]>;
  } catch {
    // ignore
  }
  return {};
}
function saveTabs(tabs: Record<string, string[]>) {
  try {
    localStorage.setItem(LS_TABS, JSON.stringify(tabs));
  } catch {
    // ignore
  }
}
function addTab(workspaceId: string, key: string) {
  const tabs = useApp.getState().tabs;
  const list = tabs[workspaceId] ?? [];
  if (list.includes(key)) return;
  const next = { ...tabs, [workspaceId]: [...list, key] };
  useApp.setState({ tabs: next });
  saveTabs(next);
}

export const useApp = create<AppState>((set, get) => {
  function patchChat(chatId: string, fn: (c: ChatSession) => ChatSession) {
    const c = get().chats[chatId];
    if (!c) return;
    set({ chats: { ...get().chats, [chatId]: fn(c) } });
  }

  function handleEvent(chatId: string, ev: StreamEvent) {
    if (ev.type === "question") {
      patchChat(chatId, (c) => ({ ...c, pendingQuestion: ev.question }));
      if (ev.question) playAlert(0.4);
      return;
    }
    if (ev.type === "goal") {
      patchChat(chatId, (c) => ({ ...c, goal: ev.goal }));
      return;
    }
    if (ev.type === "notify") {
      playAlert(0.45);
      toast(ev.title, { description: ev.body });
      try {
        if (document.hidden && localStorage.getItem("kestrel:desktop-alerts") === "on" && Notification.permission === "granted") {
          new Notification(ev.title, { body: ev.body });
        }
      } catch {
        // notifications are optional
      }
      return;
    }
    if (ev.type === "session_info_changed") {
      patchChat(chatId, (c) => ({ ...c, title: ev.title ?? c.title, modelTier: ev.modelTier ?? c.modelTier }));
      if (ev.title) void get().refreshChatList(get().chats[chatId]?.workspaceId);
      return;
    }
    if (ev.type === "status") {
      set({ liveStatus: { ...get().liveStatus, [chatId]: ev.status } });
      return;
    }
    if (ev.type === "init") {
      patchChat(chatId, (c) => ({
        ...c,
        claudeSessionId: ev.claudeSessionId || c.claudeSessionId,
        runtimeMeta: {
          ...c.runtimeMeta,
          claudeSessionId: ev.claudeSessionId,
          model: ev.model,
          permissionMode: ev.permissionMode,
          tools: ev.tools,
          mcpServers: ev.mcpServers,
        },
      }));
      return;
    }
    if (ev.type === "rate_limit") {
      patchChat(chatId, (c) => ({ ...c, runtimeMeta: { ...c.runtimeMeta, rateLimit: ev.rateLimit } }));
      return;
    }
    if (ev.type === "run_start") {
      set({ runStartedAt: { ...get().runStartedAt, [chatId]: Date.now() } });
      // Runs Kestrel starts itself (agent updates, recoveries, goal continuations) and owner input picked
      // up mid-run (steers, follow-ups) carry their user row, so add it here; the stream then fills the
      // new assistant message. A prompt sent from another client has no row here at all, so fetch it.
      let missingPrompt = false;
      patchChat(chatId, (cc) => {
        const known = cc.messages.some((m) => m.id === ev.messageId || (!ev.userMessage && m.id.startsWith("tmp-a-")));
        if (known) return { ...cc, running: true };
        missingPrompt = !ev.userMessage;
        const now = new Date().toISOString();
        const asst: ChatMessage = { id: ev.messageId, role: "assistant", text: "", thinking: "", tools: [], createdAt: now, agentId: cc.agentId };
        return { ...cc, running: true, messages: [...cc.messages, ...(ev.userMessage ? [ev.userMessage] : []), asst] };
      });
      if (missingPrompt) {
        // Server order, with the local copy of each row (it holds text streamed since the server last wrote),
        // then any rows that arrived after the server answered.
        void api.getChat(chatId).then(({ chat }) =>
          patchChat(chatId, (cc) => {
            const local = new Map(cc.messages.map((m) => [m.id, m]));
            const onServer = new Set(chat.messages.map((m) => m.id));
            return { ...cc, messages: [...chat.messages.map((m) => local.get(m.id) ?? m), ...cc.messages.filter((m) => !onServer.has(m.id))] };
          }),
        );
      }
      return;
    }
    patchChat(chatId, (c) => {
      const msgs = [...c.messages];
      let idx = -1;
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === "assistant") {
          idx = i;
          break;
        }
      }
      if (idx === -1) return c;
      msgs[idx] = applyStreamEvent(msgs[idx], ev);
      return { ...c, messages: msgs, running: ev.type === "run_end" ? false : true };
    });
    if (ev.type === "run_end") {
      set({
        liveStatus: { ...get().liveStatus, [chatId]: undefined },
        runStartedAt: { ...get().runStartedAt, [chatId]: undefined },
      });
      const chat = get().chats[chatId];
      if (ev.error && !ev.aborted) {
        playSound("steer-bell", 0.4);
        toast.error("Run failed", { description: ev.error.slice(0, 200) });
      } else if (!ev.aborted) {
        playAlert(0.45);
        const v = get().view;
        if (!(v.kind === "chat" && v.chatId === chatId) && chat) {
          toast.success(`${chat.title}: run finished`);
        }
      }
      void get().refreshChatList(chat?.workspaceId);
      const pending = get().queued[chatId] ?? [];
      if (pending.length && !ev.error) {
        set({ queued: { ...get().queued, [chatId]: [] } });
        window.setTimeout(() => void get().send(chatId, pending.join("\n\n")), 250);
        return;
      }
      // Drop background subscriptions once their run ends.
      const v = get().view;
      if (!(v.kind === "chat" && v.chatId === chatId)) unsubscribe(chatId);
    }
  }

  function subscribe(chatId: string) {
    if (subscriptions.has(chatId)) return;
    subscriptions.set(chatId, api.subscribeChat(chatId, (ev) => handleEvent(chatId, ev)));
  }
  function unsubscribe(chatId: string) {
    subscriptions.get(chatId)?.();
    subscriptions.delete(chatId);
  }

  return {
    ready: false,
    auth: null,
    agents: [],
    workspaces: [],
    activeWorkspaceId: null,
    chatList: {},
    chats: {},
    liveStatus: {},
    runStartedAt: {},
    view: { kind: "home" },
    composerDefaults: loadComposerDefaults(),
    sidebarCollapsed: false,
    paletteOpen: false,
    folderPickerOpen: false,
    queued: {},
    tabs: loadTabs(),

    queue(chatId, text) {
      set({ queued: { ...get().queued, [chatId]: [...(get().queued[chatId] ?? []), text] } });
      playSound("prune-tap", 0.3);
    },

    recallQueued(chatId) {
      const q = get().queued[chatId] ?? [];
      if (!q.length) return null;
      const lastItem = q[q.length - 1];
      set({ queued: { ...get().queued, [chatId]: q.slice(0, -1) } });
      return lastItem;
    },

    closeTab(key) {
      const tabs = { ...get().tabs };
      let next: string | "home" | null = null;
      for (const ws of Object.keys(tabs)) {
        const list = tabs[ws];
        const i = list.indexOf(key);
        if (i === -1) continue;
        const remaining = list.filter((k) => k !== key);
        tabs[ws] = remaining;
        if (viewTabKey(get().view) === key) next = remaining[Math.min(i, remaining.length - 1)] ?? "home";
      }
      set({ tabs });
      saveTabs(tabs);
      if (next === "home") get().setView({ kind: "home" });
      else if (next) get().openTab(next);
    },

    openTab(key) {
      const v = tabView(key);
      if (v.kind === "channel") get().openChannel(v.channelId);
      else if (v.kind === "run") get().openRun(v.sessionId);
      else if (v.kind === "doc") get().openDoc(v.path);
      else if (v.kind === "agent") get().openAgent(v.agentId);
      else if (v.kind === "chat") void get().openChat(v.chatId);
      else if (v.kind === "home") get().setView(v);
      else get().openView(v);
    },

    openRun(sessionId) {
      get().setView({ kind: "run", sessionId });
      const wsId = get().activeWorkspaceId;
      if (wsId) addTab(wsId, runTabKey(sessionId));
    },

    openDoc(path) {
      get().setView({ kind: "doc", path });
      const wsId = get().activeWorkspaceId;
      if (wsId) addTab(wsId, docTabKey(path));
    },

    openView(view) {
      get().setView(view);
      const key = viewTabKey(view);
      const wsId = get().activeWorkspaceId;
      if (key && wsId) addTab(wsId, key);
    },

    openAgent(agentId) {
      get().setView({ kind: "agent", agentId });
      const wsId = get().activeWorkspaceId;
      if (wsId) addTab(wsId, agentTabKey(agentId));
    },

    openChannel(channelId) {
      get().setView({ kind: "channel", channelId });
      const wsId = get().activeWorkspaceId;
      if (wsId) addTab(wsId, channelTabKey(channelId));
    },

    async init() {
      const [{ workspaces }, { agents }] = await Promise.all([api.listWorkspaces(), api.getAgents()]);
      set({ workspaces, agents });
      void get().refreshAuth();
      let wsId: string | null = null;
      try {
        wsId = localStorage.getItem(LS_WORKSPACE);
      } catch {
        // ignore
      }
      const pick = workspaces.find((w) => w.id === wsId) ?? workspaces[0];
      if (pick) await get().selectWorkspace(pick.id);
      set({ ready: true });
    },

    async refreshAuth() {
      try {
        set({ auth: await api.getAuthStatus() });
      } catch (err) {
        set({
          auth: {
            installed: false,
            cliPath: null,
            cliVersion: null,
            loggedIn: false,
            authMethod: null,
            email: null,
            orgName: null,
            subscriptionType: null,
            planTier: null,
            loginExpiresAt: null,
            error: err instanceof Error ? err.message : String(err),
          },
        });
      }
    },

    setView(v) {
      const prev = get().view;
      if (prev.kind === "chat" && !(v.kind === "chat" && v.chatId === prev.chatId)) {
        if (!get().chats[prev.chatId]?.running) unsubscribe(prev.chatId);
      }
      set({ view: v });
    },
    setSidebarCollapsed: (v) => set({ sidebarCollapsed: v }),
    setPaletteOpen: (v) => set({ paletteOpen: v }),
    setFolderPickerOpen: (v) => set({ folderPickerOpen: v }),

    async selectWorkspace(id) {
      set({ activeWorkspaceId: id });
      try {
        localStorage.setItem(LS_WORKSPACE, id);
      } catch {
        // ignore
      }
      get().setView({ kind: "home" });
      await get().refreshChatList(id);
    },

    async addWorkspace(path) {
      const { workspace } = await api.addWorkspace(path);
      const others = get().workspaces.filter((w) => w.id !== workspace.id);
      set({ workspaces: [workspace, ...others] });
      playSound("bench-open", 0.35);
      await get().selectWorkspace(workspace.id);
    },

    async removeWorkspace(id) {
      await api.removeWorkspace(id);
      const workspaces = get().workspaces.filter((w) => w.id !== id);
      set({ workspaces });
      if (get().activeWorkspaceId === id) {
        set({ activeWorkspaceId: null });
        if (workspaces[0]) await get().selectWorkspace(workspaces[0].id);
      }
    },

    async refreshChatList(workspaceId) {
      const id = workspaceId ?? get().activeWorkspaceId;
      if (!id) return;
      const { chats } = await api.listChats(id);
      set({ chatList: { ...get().chatList, [id]: chats } });
    },

    async openChat(chatId) {
      get().setView({ kind: "chat", chatId });
      const { chat } = await api.getChat(chatId);
      set({ chats: { ...get().chats, [chatId]: chat } });
      addTab(chat.workspaceId, chatId);
      if (chat.workspaceId !== get().activeWorkspaceId) {
        set({ activeWorkspaceId: chat.workspaceId });
        void get().refreshChatList(chat.workspaceId);
      }
      subscribe(chatId);
    },

    async newChat() {
      const wsId = get().activeWorkspaceId;
      if (!wsId) {
        get().setFolderPickerOpen(true);
        return null;
      }
      const { modelTier, effort, permissionMode } = get().composerDefaults;
      const { chat } = await api.createChat(wsId, { modelTier, effort, permissionMode });
      set({ chats: { ...get().chats, [chat.id]: chat } });
      addTab(wsId, chat.id);
      await get().refreshChatList(wsId);
      get().setView({ kind: "chat", chatId: chat.id });
      subscribe(chat.id);
      return chat.id;
    },

    async deleteChat(chatId) {
      const ws = get().chats[chatId]?.workspaceId ?? get().activeWorkspaceId ?? undefined;
      unsubscribe(chatId);
      get().closeTab(chatId);
      await api.deleteChat(chatId);
      const chats = { ...get().chats };
      delete chats[chatId];
      set({ chats });
      const v = get().view;
      if (v.kind === "chat" && v.chatId === chatId) set({ view: { kind: "home" } });
      await get().refreshChatList(ws);
    },

    async renameChat(chatId, title) {
      const { chat } = await api.updateChat(chatId, { title });
      patchChat(chatId, (c) => ({ ...c, title: chat.title }));
      await get().refreshChatList(chat.workspaceId);
    },

    async updateChatSettings(chatId, patch) {
      const { engine: _engine, ...defaults } = patch;
      const next = { ...get().composerDefaults, ...defaults };
      if (defaults.permissionMode && defaults.permissionMode !== "plan") next.autonomy = defaults.permissionMode;
      set({ composerDefaults: next });
      try {
        localStorage.setItem(LS_COMPOSER, JSON.stringify(next));
      } catch {
        // ignore
      }
      patchChat(chatId, (c) => ({ ...c, ...patch }));
      await api.updateChat(chatId, patch).catch(() => {});
    },

    async send(chatId, prompt, attachments = []) {
      const chat = get().chats[chatId];
      if (!chat || chat.running) return;
      subscribe(chatId);
      const now = new Date().toISOString();
      const optimisticUser: ChatMessage = { id: `tmp-u-${now}`, role: "user", text: prompt, createdAt: now, ...(attachments.length ? { attachments } : {}) };
      const optimisticAsst: ChatMessage = {
        id: `tmp-a-${now}`,
        role: "assistant",
        text: "",
        thinking: "",
        tools: [],
        createdAt: now,
        agentId: chat.agentId,
      };
      patchChat(chatId, (c) => ({
        ...c,
        running: true,
        pendingQuestion: null,
        messages: [...c.messages, optimisticUser, optimisticAsst],
        title: c.messages.length === 0 && c.title === "New chat" ? (prompt || attachments[0]?.name || c.title).replace(/\s+/g, " ").trim().slice(0, 56) : c.title,
      }));
      set({ runStartedAt: { ...get().runStartedAt, [chatId]: Date.now() } });
      playSound("lease-tick", 0.35);
      try {
        const res = await api.sendChatMessage(chatId, {
          prompt,
          modelTier: chat.modelTier,
          effort: chat.effort,
          permissionMode: chat.permissionMode,
          ...(attachments.length ? { attachments: attachments.map((a) => a.path) } : {}),
        });
        patchChat(chatId, (c) => ({
          ...c,
          messages: c.messages.map((m) =>
            m.id === optimisticUser.id
              ? res.userMessage
              : m.id === optimisticAsst.id
                ? { ...m, id: res.assistantMessageId }
                : m,
          ),
        }));
        void get().refreshChatList(chat.workspaceId);
      } catch (err) {
        patchChat(chatId, (c) => ({
          ...c,
          running: false,
          messages: c.messages.map((m) =>
            m.id === optimisticAsst.id ? { ...m, error: err instanceof Error ? err.message : String(err) } : m,
          ),
        }));
        toast.error("Message not sent", { description: err instanceof Error ? err.message : String(err) });
      }
    },

    async answer(chatId, answers) {
      const q = get().chats[chatId]?.pendingQuestion;
      if (!q || !("toolCallId" in q)) return;
      try {
        await api.answerQuestion(chatId, q.toolCallId, answers);
        playSound("lease-tick", 0.35);
      } catch (err) {
        toast.error("Answer not sent", { description: err instanceof Error ? err.message : String(err) });
      }
    },

    async abort(chatId) {
      await api.abortChat(chatId).catch(() => {});
    },
  };
});

export function useActiveWorkspace(): Workspace | null {
  return useApp((s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId) ?? null);
}
