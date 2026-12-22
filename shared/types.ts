export type ModelTier = "economy" | "balanced" | "frontier";

export type ChatEngineId = "pi" | "claude-code";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export type PermissionMode =
  | "auto"
  | "acceptEdits"
  | "plan"
  | "dontAsk"
  | "restricted";

export interface ClaudeAuthStatus {
  installed: boolean;
  cliPath: string | null;
  cliVersion: string | null;
  loggedIn: boolean;
  authMethod: string | null;
  email: string | null;
  orgName: string | null;
  subscriptionType: string | null;
  planTier: string | null;
  loginExpiresAt: string | null;
  error?: string;
}

export interface Workspace {
  id: string;
  name: string;
  path: string;
  gitBranch: string | null;
  instructionFiles: string[];
  createdAt: string;
  lastOpenedAt: string;
}

export interface AgentPersona {
  id: string;
  name: string;
  handle: string;
  role: string;
  tagline: string;
  defaultTier: ModelTier;
  accentHue: number;
  systemPrompt: string;
}

export interface ToolCallBlock {
  id: string;
  name: string;
  inputJson: string;
  input?: Record<string, unknown>;
  result?: string;
  isError?: boolean;
  status: "running" | "done" | "error";
  parentToolUseId?: string | null;
  /** Char index into the reply text where this call happened (top-level only). */
  contentOffset?: number;
  /** The newest partial result while the tool runs (a python cell's output so far, a wait dispatch's run ids); gone once `result` arrives. */
  progress?: string;
  /** When the call started and got its result. The Claude Code engine stores both; the UI sets them on live events. */
  startedAt?: string;
  endedAt?: string;
}

export interface MessageUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  thinkingTokens: number;
  costUsd: number;
  durationMs: number;
  ttftMs: number | null;
  contextWindow: number;
}

export interface QuestionOption {
  label: string;
  value: string;
}

/** A Claude Code question card: the owner's pick is sent as their next message. */
export interface CardQuestion {
  id: string;
  question: string;
  options: QuestionOption[];
  allowCustom?: boolean;
  helpText?: string;
  createdAt: string;
}

/** One question of a pi `ask_user` call . Choice questions carry 2 to 12 options. */
export interface AskUserQuestion {
  question: string;
  type: "single" | "multi" | "text";
  options?: string[];
}

/** One answer per question, in order: a string for single and text questions, a list for multi. */
export type AskUserAnswer = string | string[];

/** A pi `ask_user` call waiting on the owner; `POST /api/chats/:id/answer` with its `toolCallId` resolves it. */
export interface AskUserPending {
  id: string;
  toolCallId: string;
  questions: AskUserQuestion[];
  createdAt: string;
}

export type PendingQuestion = CardQuestion | AskUserPending;

export type GoalStatus = "active" | "paused" | "waiting" | "complete" | "dropped";

export interface Goal {
  objective: string;
  status: GoalStatus;
  iterations: number;
  maxIterations: number;
  summary?: string;
  pausedReason?: string;
  createdAt: string;
  updatedAt: string;
}

/** Why a run (or a turn inside one) started without the owner typing: the custom message that woke the agent. */
export type RunCause = "goal-continuation" | "agent-update" | "recovery" | "trigger";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  /** Messages Kestrel sends on its own render as compact rows labelled by cause; `text` holds agent-update lines. */
  meta?: { kind: RunCause };
  text: string;
  thinking?: string;
  tools?: ToolCallBlock[];
  usage?: MessageUsage;
  createdAt: string;
  error?: string;
  aborted?: boolean;
  agentId?: string;
  /** Files the owner attached to this message, copied into the workspace. */
  attachments?: MessageAttachment[];
}

/** One attached file. `path` is workspace-relative, under `.kestrel/attachments/`; `mime` comes from the name. */
export interface MessageAttachment {
  path: string;
  name: string;
  size: number;
  mime: string;
}

export interface McpServerInfo {
  name: string;
  status: string;
  source?: string;
}

export interface RateLimitInfo {
  status: string;
  utilization: number | null;
  resetsAt: number | null;
  rateLimitType: string | null;
}

export interface SessionRuntimeMeta {
  claudeSessionId: string | null;
  model: string | null;
  permissionMode: string | null;
  tools: string[];
  mcpServers: McpServerInfo[];
  rateLimit: RateLimitInfo | null;
}

export interface ChatSession {
  id: string;
  workspaceId: string;
  title: string;
  engine: ChatEngineId;
  /** pi session JSONL backing this chat (pi engine only). */
  sessionFile?: string | null;
  agentId: string;
  modelTier: ModelTier;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  claudeSessionId: string | null;
  messages: ChatMessage[];
  runtimeMeta: SessionRuntimeMeta;
  createdAt: string;
  updatedAt: string;
  running?: boolean;
  pendingQuestion?: PendingQuestion | null;
  goal?: Goal | null;
}

export type SessionKind = "chat" | "specialist" | "task" | "listen" | "conversation" | "trajectory";

/** One pi session in the bridge pool. */
export interface SessionRecord {
  id: string;
  kind: SessionKind;
  agentId: string;
  workspaceId: string;
  cwd: string;
  parentId?: string;
  sessionFile?: string;
  tier: ModelTier;
  /** Runs the session on this model and not its tier's. Swarm trajectories set it when the owner added explore models. */
  model?: { provider: string; model: string };
  createdAt: string;
  /** Tools this session must not get even though its kind lists them (a task started from a conversation). */
  disabledTools?: string[];
  /** The most output one model call may produce, below the tier model's own limit. Swarm trajectories set it so a call's cost has a bound. */
  maxOutputTokens?: number;
}

/** A non-chat session's projection (`$KESTREL_HOME/projections/<id>.json`), and what `GET /api/runs/:id` returns for any session. */
export interface RunProjection {
  record: SessionRecord;
  title: string;
  modelTier: ModelTier;
  effort: EffortLevel;
  messages: ChatMessage[];
  sessionFile: string | null;
  goal?: Goal | null;
  pendingQuestion?: PendingQuestion | null;
  createdAt: string;
  updatedAt: string;
}

export interface PlanStep {
  step: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ChatSummary {
  id: string;
  workspaceId: string;
  title: string;
  engine: ChatEngineId;
  agentId: string;
  modelTier: ModelTier;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  messageCount: number;
  preview: string;
  createdAt: string;
  updatedAt: string;
  running: boolean;
}

export type ChannelKind = "public" | "private";

export interface Channel {
  id: string;
  workspaceId: string;
  name: string;
  purpose: string;
  kind: ChannelKind;
  isGeneral: boolean;
  archivedAt: string | null;
  /** Roster ids of the agents in the channel. */
  memberIds: string[];
  createdAt: string;
}

// Channels, deliveries and issues in kestrel-api's SQLite store.

export type ActorKind = "human" | "agent";

export type SubjectKind = "channel" | "issue";

export interface MessageReaction {
  emoji: string;
  actorIds: string[];
}

export interface ConversationMessage {
  id: string;
  workspaceId: string;
  subjectKind: SubjectKind;
  /** Channel id or issue id. */
  subjectId: string;
  /** Thread root; threads are one level deep. */
  parentId: string | null;
  actorKind: ActorKind;
  /** Roster id for agents, "owner" for the human. */
  actorId: string;
  body: string;
  /** Roster ids @mentioned in the body. */
  mentions: string[];
  reactions: MessageReaction[];
  replyCount: number;
  resolvedAt: string | null;
  createdAt: string;
}

export type DeliveryKind = "listen" | "reply" | "trigger";

export type DeliveryStatus = "pending" | "running" | "completed" | "failed";

export type RespondDecision = "silent" | "react" | "reply" | "join";

export type Feeling = "playful" | "gratitude" | "love" | "laughter" | "agree" | "celebrate" | "looking" | "done";

export interface Delivery {
  id: string;
  messageId: string;
  agentId: string;
  kind: DeliveryKind;
  status: DeliveryStatus;
  notBefore: string;
  /** Agent hops between the human post that started the chain and this delivery. */
  depth: number;
  /** Agents that already posted in the chain, oldest first. */
  ancestry: string[];
  /** `listen-<uuid>`, or `conv-<thread8>-<agentId>` for reply and trigger deliveries. */
  sessionId: string;
  responseMessageId: string | null;
  decision: RespondDecision | null;
  reason: string | null;
  attempts: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  /** Present exactly when `kind` is `trigger`: which of the agent's own triggers woke it. */
  trigger?: TriggerWake;
}

/** What a trigger delivery carries: the trigger that fired, why, and where the agent should answer. */
export interface TriggerWake {
  /** The trigger's folder name under `.kestrel/agents/<agentId>/triggers/`. */
  name: string;
  reason: string;
  /** `thread` answers in the waking message's thread; `channel` posts at the top of the channel. */
  replyIn: "thread" | "channel";
  /** What makes this wake distinct; a second wake with the same trigger and key is declined. Empty means the message. */
  key: string;
}

/** Body of `POST {bridge}/internal/deliveries`. */
export interface DeliveryPayload {
  delivery: Delivery;
  message: ConversationMessage;
  channel: Channel;
  /** The thread (root and replies) when `message` is a reply, else the channel's top-level messages; oldest first, ending with `message`. */
  recentMessages: ConversationMessage[];
  workspace: { id: string; name: string; path: string };
}

export type IssueStatus = "backlog" | "todo" | "in_progress" | "in_review" | "done" | "canceled";

export interface Issue {
  id: string;
  workspaceId: string;
  /** `<project key>-<n>`, or `KES-<n>` without a project. */
  key: string;
  title: string;
  body: string;
  status: IssueStatus;
  assigneeId: string | null;
  projectId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IssueProject {
  id: string;
  workspaceId: string;
  key: string;
  name: string;
  createdAt: string;
}

export interface FileTreeNode {
  name: string;
  path: string;
  kind: "file" | "dir";
  size?: number;
  children?: FileTreeNode[];
}

export interface BrowseDirEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
  hasClaudeMd: boolean;
}

export type StreamEvent =
  /** `userMessage` is set when the run picks up input the owner queued mid-run (a steer or follow-up). */
  | { type: "run_start"; messageId: string; userMessage?: ChatMessage }
  | { type: "snapshot"; message: ChatMessage }
  | { type: "question"; question: PendingQuestion | null }
  | { type: "goal"; goal: Goal | null }
  | { type: "notify"; title: string; body?: string }
  | {
      type: "init";
      claudeSessionId: string;
      model: string;
      permissionMode: string;
      tools: string[];
      mcpServers: McpServerInfo[];
    }
  | { type: "status"; status: string }
  /** The agent renamed the session (`set_session_name`) or switched its tier (`model_tier`). */
  | { type: "session_info_changed"; title?: string; modelTier?: ModelTier }
  | { type: "thinking_delta"; delta: string }
  | { type: "text_delta"; delta: string }
  | {
      type: "tool_start";
      id: string;
      name: string;
      parentToolUseId?: string | null;
      contentOffset?: number;
      /** Set by the Claude Code engine, so its crew rows can show how long a subagent has worked. */
      startedAt?: string;
    }
  | { type: "tool_input_delta"; id: string; partialJson: string }
  | {
      type: "tool_use_complete";
      id: string;
      name: string;
      input: Record<string, unknown>;
      parentToolUseId?: string | null;
      contentOffset?: number;
    }
  | {
      type: "tool_result";
      id: string;
      output: string;
      isError: boolean;
      /** Set by the Claude Code engine, with `tool_start`'s `startedAt`. */
      endedAt?: string;
    }
  /** A running tool's partial result (pi `tool_execution_update`), at most one per PiManager every 100 ms; `output` replaces the previous one. */
  | { type: "tool_progress"; id: string; output: string }
  | { type: "rate_limit"; rateLimit: RateLimitInfo }
  | {
      type: "run_end";
      messageId: string;
      usage?: MessageUsage;
      aborted?: boolean;
      error?: string;
    };

/**
 * One piece of crew work: a specialist run started by the `agents` tool or a task started by the `tasks` tool.
 * Stored as `$KESTREL_HOME/runs/<id>.json`.
 *
 * queued → running → completed | failed | stopped, and queued → stopped | skipped | failed (a chain step
 * whose previous step did not complete is skipped). A task moves to running as soon as it is created.
 */
export type CrewRunStatus = "queued" | "running" | "completed" | "failed" | "stopped" | "skipped";

interface CrewRunBase {
  /** `run-<8 hex>` for a specialist run, `task-<8 hex>` for a task (which is also its session id). */
  id: string;
  /** The pi session doing the work. */
  sessionId: string;
  /** The session that started it. */
  parentId: string;
  /** The chat whose caps it counts against; the parent itself while delegation is one level deep. */
  chatId: string;
  workspaceId: string;
  agentId: string;
  /** The message the session was sent: the job's task (plus a chain's previous output) or the task brief. */
  brief: string;
  modelTier: ModelTier;
  status: CrewRunStatus;
  /** The output's first 220 characters, whitespace collapsed. */
  preview?: string;
  /** `out_<20 hex>`: the whole output in the workspace output store, readable as `outputs["…"]` from Python. */
  outputRef?: string;
  error?: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  /** The `agents` or `tasks` call that started it, so the UI draws the run under that call. */
  toolCallId?: string;
}

export interface SpecialistRun extends CrewRunBase {
  kind: "specialist";
  execution: "wait" | "background";
  strategy: "parallel" | "chain";
  sessionMode: "persistent" | "invocation";
  /** Its index in the dispatch's `jobs`; a dispatch's runs share `createdAt`, so this is what orders them. */
  job?: number;
}

export interface TaskRun extends CrewRunBase {
  kind: "task";
  /** The caller's name for the task (`task_id` in the tool). */
  taskId: string;
}

export type CrewRun = SpecialistRun | TaskRun;

// Models and tiers as the UI sees them. The bridge never sends a stored key back.

/** Where a provider's key comes from. A key's value never crosses the bridge's HTTP surface. */
export type ApiKeyState =
  /** No key, or the dummy `"none"` a local server takes. */
  | { kind: "none" }
  /** A key written into models.json. */
  | { kind: "saved" }
  /** `$NAME` in models.json: read from that environment variable. */
  | { kind: "env"; name: string }
  /** `!command` in models.json: pi runs it per request. Set only by editing the file. */
  | { kind: "command" }
  /** A pi built-in provider with no entry in models.json, authorised through pi itself (its auth file or an env var). */
  | { kind: "pi"; source: string }
  /** A pi built-in connected in Settings → Providers: a sign-in or a pasted key in pi's auth file. */
  | { kind: "connected"; via: "sign-in" | "key" }
  /** A pi built-in with no credentials at all, so its requests fail until it is connected. */
  | { kind: "missing" };

/** An account Settings → Providers can connect. */
export type ConnectionId = "chatgpt" | "openrouter" | "anthropic" | "claude-code";

/** Whether pi holds credentials for a provider, and where they come from. Only pi's auth file is Kestrel's to change. */
export type ConnectionState =
  | { connected: false }
  /** A sign-in or a pasted key in pi's auth file (`$KESTREL_HOME/pi/auth.json`, mode 600). Disconnect removes it. */
  | { connected: true; via: "sign-in" | "key" }
  /** An environment variable the bridge started with (`detail` names it), or a key in models.json. Kestrel leaves these alone. */
  | { connected: true; via: "environment" | "models.json"; detail: string };

/** A sign-in in progress. A finished one leaves no login behind: the card then reads its `ConnectionState`. */
export type LoginView =
  | { status: "starting" }
  /** Open `url` in the browser. `pasteHint` is how the address the browser ends on starts, for pasting it back by hand. */
  | { status: "waiting"; url: string; pasteHint: string | null }
  /** A pasted address was handed to pi, which is exchanging it for credentials. */
  | { status: "finishing" }
  | { status: "failed"; error: string };

export interface ProviderModel {
  id: string;
  name: string;
  /** The most its provider charges per million tokens, when pi's catalogue knows. */
  price?: { inputPerMTok: number; outputPerMTok: number };
}

/** One card on Settings → Providers. */
export type ProviderView =
  | {
      kind: "pi";
      id: Exclude<ConnectionId, "claude-code">;
      label: string;
      /** The account's short name in sentences: ChatGPT, OpenRouter, Anthropic. */
      name: string;
      /** The pi provider the account authorises: `openai`, `openrouter` or `anthropic`. */
      provider: string;
      /** Offers pi's browser sign-in. */
      signIn: boolean;
      /** Takes a pasted API key. */
      pasteKey: boolean;
      state: ConnectionState;
      login: LoginView | null;
      modelCount: number;
      /** The model this account puts on each tier when it becomes the default, from pi's catalog. */
      picks: Record<ModelTier, ProviderModel>;
      /** The tiers that point at this account's provider now. */
      usedBy: ModelTier[];
    }
  /** The owner's Claude plan, through the official `claude` binary (the `claude-code` engine). Its status is `GET /api/auth/status`. */
  | { kind: "claude-code"; id: "claude-code"; label: string };

/** `GET /api/providers`, and what every provider route answers with. */
export interface ProvidersView {
  providers: ProviderView[];
  /** The tiers still on the stock local model, which the next account to connect takes over. */
  localTiers: ModelTier[];
}

/** A provider a tier can point at: one models.json defines, or a pi built-in that has credentials. */
export interface ProviderChoice {
  name: string;
  label: string;
  source: "models.json" | "connected";
  models: ProviderModel[];
}

/** One tier as `GET /api/models` reports it: what it points at, what that model can do, and whether its server answers. */
export interface TierModelInfo {
  tier: ModelTier;
  provider: string;
  /** The model id requests carry. */
  model: string;
  /** The catalog's display name, else the id. */
  name: string;
  /** Where requests go: the provider's base URL. */
  baseUrl: string | null;
  /** The wire protocol, such as `openai-completions`. */
  api: string | null;
  /** pi's thinking levels for this model (`off` only when it cannot think). */
  thinkingLevels: string[];
  contextWindow: number | null;
  maxTokens: number | null;
  /** The model takes images as input (pi's `input` includes `image`), so attached images reach it as pictures. */
  images: boolean;
  key: ApiKeyState;
  /** A quick unauthenticated request to the base URL got an HTTP answer. */
  answers: boolean;
  /** Why it did not answer (refused, timed out). */
  probeError?: string;
  /** The other tiers on the same provider: a base URL or key edit changes them too. */
  sharedWith: ModelTier[];
}

/** `GET /api/models`, and what a save returns. */
export interface ModelsView {
  /** The models.json the bridge reads and writes. */
  file: string;
  /** Frontier, balanced, economy: the order tiers are listed in. */
  tiers: TierModelInfo[];
  /** What the provider field offers: providers with credentials first, then the file's own, each with its models. */
  choices: ProviderChoice[];
}

/** `PUT /api/models/tiers/:tier`: point a tier at a provider and model. A base URL or key edits the provider entry. */
export interface TierEdit {
  provider: string;
  model: string;
  /** The provider's base URL. Needed when the provider is new and is not one of pi's built-ins. */
  baseUrl?: string;
  /** Replaces the provider's key. Omitted or empty keeps the saved one. */
  apiKey?: string;
}

/** `POST /api/models/test { tier, edit? }`: one short completion through pi on the tier as it is, or as the edit would make it. */
export type ModelTestResult = { ok: true; ms: number; reply: string } | { ok: false; error: string };
