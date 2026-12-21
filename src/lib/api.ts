import type {
  AgentPersona,
  AskUserAnswer,
  BrowseDirEntry,
  Channel,
  ChatEngineId,
  ChatMessage,
  ChatSession,
  ConnectionId,
  ChatSummary,
  ClaudeAuthStatus,
  ConversationMessage,
  CrewRun,
  Delivery,
  EffortLevel,
  FileTreeNode,
  Issue,
  IssueStatus,
  MessageAttachment,
  ModelTestResult,
  ModelsView,
  ModelTier,
  PermissionMode,
  ProvidersView,
  RunProjection,
  StreamEvent,
  TierEdit,
  Workspace,
} from "../../shared/types.js";
import type { RunMessageReceipt, RunMessageRequest } from "../../shared/run-messages.js";
import type { TriggerFiles, TriggersPage, TriggerView } from "../../shared/triggers.js";

/** `GET /api/crew`: the roster that channels, mentions and deliveries use (ids like `main`, `critic`). */
export interface Crew {
  lead: { id: string; name: string };
  specialists: Array<{ id: string; name: string; role: string; description: string; sessionMode?: "persistent" }>;
}

export async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  getAuthStatus: () => req<ClaudeAuthStatus>("/api/auth/status"),
  launchClaudeLogin: () =>
    req<{ started: boolean; message: string }>("/api/auth/login", {
      method: "POST",
    }),
  getAgents: () => req<{ agents: AgentPersona[] }>("/api/agents"),

  browseFs: (path?: string) =>
    req<{
      currentPath: string;
      parentPath: string | null;
      quickRoots: Array<{ label: string; path: string }>;
      entries: BrowseDirEntry[];
    }>(`/api/fs/browse${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  pickNativeFolder: () =>
    req<{ path: string | null }>("/api/fs/pick-native", { method: "POST" }),

  listWorkspaces: () => req<{ workspaces: Workspace[] }>("/api/workspaces"),
  addWorkspace: (path: string) =>
    req<{ workspace: Workspace }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  removeWorkspace: (id: string) =>
    req<{ ok: boolean }>(`/api/workspaces/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  getWorkspaceTree: (id: string) =>
    req<{ tree: FileTreeNode[]; workspace: Workspace }>(
      `/api/workspaces/${encodeURIComponent(id)}/tree`,
    ),
  readFile: (workspaceId: string, path: string) =>
    req<{ path: string; content: string; size: number; truncated: boolean }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/file?path=${encodeURIComponent(path)}`,
    ),
  writeFile: (workspaceId: string, path: string, content: string) =>
    req<{ path: string; size: number }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/file`,
      {
        method: "PUT",
        body: JSON.stringify({ path, content }),
      },
    ),

  listChats: (workspaceId: string) =>
    req<{ chats: ChatSummary[] }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chats`,
    ),
  createChat: (
    workspaceId: string,
    opts?: {
      title?: string;
      agentId?: string;
      modelTier?: ModelTier;
      effort?: EffortLevel;
      permissionMode?: PermissionMode;
      engine?: ChatEngineId;
    },
  ) =>
    req<{ chat: ChatSession }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chats`,
      {
        method: "POST",
        body: JSON.stringify(opts ?? {}),
      },
    ),
  getChat: (chatId: string) =>
    req<{ chat: ChatSession }>(`/api/chats/${encodeURIComponent(chatId)}`),
  updateChat: (
    chatId: string,
    patch: Partial<{
      title: string;
      modelTier: ModelTier;
      effort: EffortLevel;
      permissionMode: PermissionMode;
      agentId: string;
      engine: ChatEngineId;
    }>,
  ) =>
    req<{ chat: ChatSession }>(`/api/chats/${encodeURIComponent(chatId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteChat: (chatId: string) =>
    req<{ ok: boolean }>(`/api/chats/${encodeURIComponent(chatId)}`, {
      method: "DELETE",
    }),
  sendChatMessage: (
    chatId: string,
    body: {
      prompt: string;
      modelTier: ModelTier;
      effort: EffortLevel;
      permissionMode: PermissionMode;
      /** Workspace paths of files uploaded with `uploadAttachment`. */
      attachments?: string[];
    },
  ) =>
    req<{ userMessage: ChatMessage; assistantMessageId: string }>(
      `/api/chats/${encodeURIComponent(chatId)}/messages`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  answerQuestion: (chatId: string, toolCallId: string, answers: AskUserAnswer[]) =>
    req<{ ok: boolean }>(`/api/chats/${encodeURIComponent(chatId)}/answer`, {
      method: "POST",
      body: JSON.stringify({ toolCallId, answers }),
    }),
  /** Copies one file into the workspace's attachments folder; the body is the file itself. */
  uploadAttachment: (workspaceId: string, file: Blob, name: string) =>
    req<{ attachment: MessageAttachment }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/attachments?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    }),
  goalAction: (chatId: string, op: "drop" | "resume" | "pause") =>
    req<{ goal: unknown }>(`/api/chats/${encodeURIComponent(chatId)}/goal`, {
      method: "POST",
      body: JSON.stringify({ op }),
    }),
  abortChat: (chatId: string) =>
    req<{ ok: boolean; aborted: boolean }>(
      `/api/chats/${encodeURIComponent(chatId)}/abort`,
      { method: "POST" },
    ),

  subscribeChat(chatId: string, onEvent: (ev: StreamEvent) => void): () => void {
    const es = new EventSource(
      `/api/chats/${encodeURIComponent(chatId)}/stream`,
    );
    es.onmessage = (evt) => {
      try {
        onEvent(JSON.parse(evt.data) as StreamEvent);
      } catch {
        // Ignore malformed SSE lines
      }
    };
    return () => {
      es.close();
    };
  },

  getCrew: () => req<Crew>("/api/crew"),

  /** The specialist runs and tasks a session started, oldest first. */
  listRuns: (parentId: string) => req<{ runs: CrewRun[] }>(`/api/runs?parentId=${encodeURIComponent(parentId)}`),
  getRun: (sessionId: string) => req<{ run: RunProjection & { running: boolean } }>(`/api/runs/${encodeURIComponent(sessionId)}`),
  subscribeRun(sessionId: string, onEvent: (ev: StreamEvent) => void): () => void {
    const es = new EventSource(`/api/runs/${encodeURIComponent(sessionId)}/stream`);
    es.onmessage = (evt) => {
      try {
        onEvent(JSON.parse(evt.data) as StreamEvent);
      } catch {
        // Ignore malformed SSE lines
      }
    };
    return () => es.close();
  },

  listChannels: (workspaceId: string) =>
    req<{ channels: Channel[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/channels`),
  createChannel: (workspaceId: string, input: { name: string; purpose: string; members: string[] }) =>
    req<{ channel: Channel }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/channels`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listChannelMessages: (channelId: string, limit = 50) =>
    req<{ channel: Channel; messages: ConversationMessage[] }>(
      `/api/channels/${encodeURIComponent(channelId)}/messages?limit=${limit}`,
    ),
  /** Posts as the owner; a `parentId` makes it a thread reply. */
  postChannelMessage: (channelId: string, body: string, parentId?: string) =>
    req<{ message: ConversationMessage; deliveries: Delivery[] }>(`/api/channels/${encodeURIComponent(channelId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ body, parentId }),
    }),
  getThread: (messageId: string) =>
    req<{ root: ConversationMessage; replies: ConversationMessage[] }>(`/api/messages/${encodeURIComponent(messageId)}/thread`),
  listDeliveries: (messageId: string) =>
    req<{ deliveries: Delivery[] }>(`/api/messages/${encodeURIComponent(messageId)}/deliveries`),
  react: (messageId: string, emoji: string) =>
    req<{ message: ConversationMessage }>(`/api/messages/${encodeURIComponent(messageId)}/react`, {
      method: "POST",
      body: JSON.stringify({ emoji }),
    }),
  unreact: (messageId: string, emoji: string) =>
    req<{ message: ConversationMessage }>(`/api/messages/${encodeURIComponent(messageId)}/unreact`, {
      method: "POST",
      body: JSON.stringify({ emoji }),
    }),

  listIssues: (workspaceId: string) =>
    req<{ issues: Issue[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/issues`),
  createIssue: (workspaceId: string, input: { title: string; assigneeId?: string | null }) =>
    req<{ issue: Issue }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/issues`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateIssue: (issueId: string, patch: Partial<{ title: string; status: IssueStatus; assigneeId: string | null }>) =>
    req<{ issue: Issue }>(`/api/issues/${encodeURIComponent(issueId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  /** Each tier's provider, model and whether its server answers. Keys are never included. */
  getModels: () => req<ModelsView>("/api/models"),
  saveTier: (tier: ModelTier, edit: TierEdit) =>
    req<ModelsView>(`/api/models/tiers/${tier}`, { method: "PUT", body: JSON.stringify(edit) }),
  /** One short completion on the tier as saved, or as `edit` would make it. */
  testTier: (tier: ModelTier, edit?: TierEdit) =>
    req<ModelTestResult>("/api/models/test", { method: "POST", body: JSON.stringify({ tier, edit }) }),

  getProviders: () => req<ProvidersView>("/api/providers"),
  /** Starts pi's browser sign-in; the account's `login` then carries the address to open. */
  startProviderLogin: (id: ConnectionId) => req<ProvidersView>(`/api/providers/${id}/login`, { method: "POST" }),
  pasteProviderLogin: (id: ConnectionId, url: string) => req<ProvidersView>(`/api/providers/${id}/login/paste`, { method: "POST", body: JSON.stringify({ url }) }),
  cancelProviderLogin: (id: ConnectionId) => req<ProvidersView>(`/api/providers/${id}/login`, { method: "DELETE" }),
  saveProviderKey: (id: ConnectionId, key: string) => req<ProvidersView>(`/api/providers/${id}/key`, { method: "POST", body: JSON.stringify({ key }) }),
  disconnectProvider: (id: ConnectionId) => req<ProvidersView>(`/api/providers/${id}`, { method: "DELETE" }),
  /** Points all three tiers at the account's picks. */
  useProviderForEveryTier: (id: ConnectionId) => req<ProvidersView>(`/api/providers/${id}/use`, { method: "POST" }),

  /** `config.json`: the engine new chats start on, among others. */
  getConfig: () => req<{ config: { defaultEngine: ChatEngineId } }>("/api/config"),
  setDefaultEngine: (defaultEngine: ChatEngineId) =>
    req<{ config: { defaultEngine: ChatEngineId } }>("/api/config", { method: "PATCH", body: JSON.stringify({ defaultEngine }) }),

  /** One agent's triggers with what the runner did, and its recent decisions. */
  listTriggers: (workspaceId: string, agentId: string) =>
    req<TriggersPage>(`/api/workspaces/${encodeURIComponent(workspaceId)}/triggers?agent=${encodeURIComponent(agentId)}`),
  createTrigger: (workspaceId: string, input: { agentId: string; name: string; meta: string; check: string }) =>
    req<{ trigger: TriggerView }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/triggers`, { method: "POST", body: JSON.stringify(input) }),
  readTrigger: (workspaceId: string, agentId: string, name: string) => req<{ files: TriggerFiles }>(triggerPath(workspaceId, agentId, name)),
  /** Writes the files given; TRIGGER.md must pass the runner's parser or nothing is written. */
  saveTrigger: (workspaceId: string, agentId: string, name: string, files: Partial<Record<keyof TriggerFiles, string>>) =>
    req<{ trigger: TriggerView }>(triggerPath(workspaceId, agentId, name), { method: "PUT", body: JSON.stringify(files) }),
  switchTrigger: (workspaceId: string, agentId: string, name: string, enabled: boolean) =>
    req<{ trigger: TriggerView }>(triggerPath(workspaceId, agentId, name), { method: "PATCH", body: JSON.stringify({ enabled }) }),
  deleteTrigger: (workspaceId: string, agentId: string, name: string) => req<{ ok: true }>(triggerPath(workspaceId, agentId, name), { method: "DELETE" }),

  /** The owner's message to a crew run from its tab: a steer while it runs, or a new run of a finished persistent specialist. */
  messageRun: (sessionId: string, input: RunMessageRequest) =>
    req<RunMessageReceipt>(`/api/runs/${encodeURIComponent(sessionId)}/message`, { method: "POST", body: JSON.stringify(input) }),
};

function triggerPath(workspaceId: string, agentId: string, name: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/triggers/${encodeURIComponent(agentId)}/${encodeURIComponent(name)}`;
}
