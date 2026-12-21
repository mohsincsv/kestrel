import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { Channel, ConversationMessage, Delivery, DeliveryPayload, Feeling, Issue, IssueProject, IssueStatus, RespondDecision } from "../../../shared/types.js";
import { leadName, readConfig, readRoster } from "../../engine/crew.js";
import { ownerFallback } from "../../owner.js";
import { currentDelivery } from "../delivery-ledger.js";
import type { SessionHost } from "../host.js";
import { reply, stringEnum } from "./util.js";

// respond (listen mode), channels and issues: the usual schemas mapped onto kestrel-api's REST
// routes. Agents post as themselves. A session answering a delivery passes the
// delivery's id with each post, so the chain's depth and ancestry continue; a chat has no delivery and passes none.

const API_URL = (process.env.KESTREL_API_URL || `http://127.0.0.1:${process.env.KESTREL_PORT || 4177}`).replace(/\/+$/, "");

/** kestrel-api's JSON reply. A refusal is thrown with the API's own reason, which pi hands the model as a tool error. */
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    const code = (err as { cause?: { code?: string } }).cause?.code;
    throw new Error(`Kestrel's API at ${API_URL} could not be reached (${code ?? String(err)}). Try again in a moment.`);
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(`Kestrel refused that (${res.status}): ${data.error ?? res.statusText}`);
  return data;
}

const FEELINGS = Object.keys({
  playful: 1,
  gratitude: 1,
  love: 1,
  laughter: 1,
  agree: 1,
  celebrate: 1,
  looking: 1,
  done: 1,
} satisfies Record<Feeling, 1>) as Feeling[];

const MAX_AGENT_BODY = 600;

/** Cuts a body to kestrel-api's 600-character cap at a word boundary. */
function clip(text: string): string {
  if (text.length <= MAX_AGENT_BODY) return text;
  const cut = text.slice(0, MAX_AGENT_BODY - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), MAX_AGENT_BODY - 80)).trimEnd()}…`;
}

/**
 * An @mentioned agent that answers in plain text instead of calling `channels` would leave the owner with no reply;
 * small models do this often. When a reply delivery's turn completed and the agent posted nothing for it, its final
 * text goes up as its threaded reply, carrying the delivery id so the chain and the status line stay right. The same
 * posts only what the agent sends; this is Kestrel's choice.
 */
export async function postUnsentAnswer(payload: DeliveryPayload, finalText: string): Promise<boolean> {
  const text = finalText.trim();
  if (!text || /^NO_REPLY\b/i.test(text)) return false;
  const { deliveries } = await api<{ deliveries: Delivery[] }>("GET", `/api/messages/${payload.message.id}/deliveries`);
  const current = deliveries.find((d) => d.id === payload.delivery.id);
  if (!current || current.responseMessageId || current.decision) return false;
  await api("POST", `/api/channels/${payload.channel.id}/messages`, {
    body: clip(text),
    parentId: payload.message.parentId ?? payload.message.id,
    deliveryId: payload.delivery.id,
    actorKind: "agent",
    actorId: payload.delivery.agentId,
  });
  return true;
}

export const ownerName = () => readConfig().ownerName || ownerFallback() || "the owner";

/** One message per line, thread replies indented under their root, with the id the `channels` tool takes. */
export function messageLines(messages: ConversationMessage[]): string {
  const roster = readRoster();
  const names = new Map<string, string>([[roster.lead.id, leadName()], ...roster.specialists.map((s) => [s.id, s.name] as const)]);
  const owner = ownerName();
  return messages
    .map((m) => {
      const who = m.actorKind === "human" ? `${owner} (owner)` : `${names.get(m.actorId) ?? m.actorId} (@${m.actorId})`;
      const extras = [
        m.replyCount ? `${m.replyCount} ${m.replyCount === 1 ? "reply" : "replies"}` : "",
        m.reactions.map((r) => `${r.emoji} ${r.actorIds.join(", ")}`).join("; "),
      ].filter(Boolean);
      const indent = m.parentId ? "  " : "";
      const body = m.body.replace(/\n/g, `\n${indent}  `);
      return `${indent}- [${m.id}] ${who}: ${body}${extras.length ? ` (${extras.join("; ")})` : ""}`;
    })
    .join("\n");
}

function need<T>(value: T | undefined | null | "", name: string, action: string): T {
  if (value === undefined || value === null || value === "") throw new Error(`\`${name}\` is required for ${action}.`);
  return value;
}

const notBuilt = (tool: string) => async (_h: SessionHost, args: { action: string }) => {
  throw new Error(`\`${tool} ${args.action}\` isn't built in Kestrel yet. Use one of the other actions.`);
};

const query = (params: Record<string, string | number | undefined>) => {
  const q = new URLSearchParams(Object.entries(params).filter((e): e is [string, string | number] => e[1] !== undefined && e[1] !== "").map(([k, v]) => [k, String(v)]));
  return q.size ? `?${q}` : "";
};

const actor = (h: SessionHost) => ({ actorKind: "agent", actorId: h.record.agentId });


const respondParams = Type.Object({
  decision: stringEnum(["silent", "react", "reply", "join"] as const satisfies readonly RespondDecision[], "silent, react, reply or join."),
  feeling: Type.Optional(stringEnum(FEELINGS, "For react: the feeling to show.")),
  body: Type.Optional(Type.String({ minLength: 1, maxLength: 600, description: "For reply: your answer, at most 600 characters." })),
  reason: Type.Optional(Type.String({ maxLength: 120, description: "Why you chose this, in a few words (at most 120 characters)." })),
});

const RESPONDED: Record<RespondDecision, string> = {
  silent: "You stayed silent.",
  react: "Your reaction is on the message.",
  reply: "Your reply is posted in the thread.",
  join: "You joined. Kestrel opens a conversation for you next, so end this turn now.",
};

/** Listen mode's one tool: the agent's answer to the delivery that woke it, at most once per turn. */
export function respondTool(host: SessionHost): ExtensionFactory {
  return (pi) => {
    let answered: string | null = null;
    pi.registerTool(
      defineTool({
        name: "respond",
        label: "Respond",
        description:
          "Answer the channel message that woke you. Call it once, then stop. `silent`: nothing to add (the usual answer). `react` with a `feeling`: acknowledge it without words. `reply` with a `body` (at most 600 characters): a short answer in its thread. `join`: it needs real work from you, so Kestrel opens a conversation for you. Add a short `reason`.",
        parameters: respondParams,
        async execute(_id, params) {
          const payload = currentDelivery(host.record.id);
          if (!payload) return reply("No channel message is waiting for your answer in this session.", true);
          const { delivery, message } = payload;
          if (answered === delivery.id) return reply("You already answered this message, and it takes one answer. End your turn now.", true);
          await api("POST", `/api/messages/${message.id}/respond`, { agentId: host.record.agentId, deliveryId: delivery.id, ...params });
          answered = delivery.id;
          return reply(RESPONDED[params.decision]);
        },
      }),
    );
  };
}


const CHANNEL_ACTIONS = [
  "list", "read", "thread", "search", "pins", "post", "reply", "react", "unreact",
  "edit", "delete", "pin", "resolve", "create", "update", "archive", "add_member", "remove_member",
] as const;

const channelParams = Type.Object({
  action: stringEnum(CHANNEL_ACTIONS),
  channel: Type.Optional(Type.String({ description: "A channel name like `general`, or its id." })),
  message_id: Type.Optional(Type.String({ description: "A message id (`msg-…`)." })),
  body: Type.Optional(Type.String({ description: "The message text. Yours are capped at 600 characters." })),
  in_thread: Type.Optional(Type.Boolean({ description: "For reply: false posts in the channel instead of the message's thread. Default true." })),
  q: Type.Optional(Type.String({ description: "For search: text to look for." })),
  feeling: Type.Optional(stringEnum(FEELINGS, "For react and unreact.")),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "For read: how many recent messages (default 30)." })),
  name: Type.Optional(Type.String({ description: "For create and update: the channel name, a short slug." })),
  purpose: Type.Optional(Type.String({ description: "For create and update: what the channel is for." })),
  kind: Type.Optional(stringEnum(["public", "private"] as const)),
  members: Type.Optional(Type.Array(Type.String(), { description: "For create: crew ids. Leave out for the whole crew." })),
  agent: Type.Optional(Type.String({ description: "For add_member and remove_member: a crew id." })),
});

type ChannelArgs = Static<typeof channelParams>;

async function findChannel(h: SessionHost, ref: string | undefined, action: string): Promise<Channel> {
  const wanted = need(ref, "channel", action).replace(/^#/, "").toLowerCase();
  const { channels } = await api<{ channels: Channel[] }>("GET", `/api/workspaces/${h.record.workspaceId}/channels?archived=true`);
  const found = channels.find((c) => c.id === ref || c.name.toLowerCase() === wanted);
  if (!found) throw new Error(`There's no channel "${ref}". Channels here: ${channels.map((c) => `#${c.name}`).join(", ")}.`);
  return found;
}

/** In a conversation, reply and react answer only the message that woke the agent; elsewhere they need a message id. */
function answerTarget(h: SessionHost, messageId: string | undefined, action: string): string {
  const woke = currentDelivery(h.record.id)?.message;
  if (!woke) return need(messageId, "message_id", action);
  if (messageId && messageId !== woke.id) {
    throw new Error(`In this conversation, ${action} answers only the message that woke you (${woke.id}). Leave \`message_id\` out, or use \`post\` to start something new.`);
  }
  return woke.id;
}

async function postAsAgent(h: SessionHost, channel: Channel, body: string, parentId?: string): Promise<ConversationMessage> {
  const deliveryId = currentDelivery(h.record.id)?.delivery.id;
  const { message } = await api<{ message: ConversationMessage }>("POST", `/api/channels/${channel.id}/messages`, { body, parentId, deliveryId, ...actor(h) });
  return message;
}

const channelLine = (c: Channel) =>
  `#${c.name} (${c.id})${c.archivedAt ? " [archived]" : ""}${c.purpose ? `: ${c.purpose}` : ""} Members: ${c.memberIds.join(", ") || "none"}.`;

const CHANNEL_HANDLERS: Record<ChannelArgs["action"], (h: SessionHost, a: ChannelArgs) => Promise<string>> = {
  async list(h) {
    const { channels } = await api<{ channels: Channel[] }>("GET", `/api/workspaces/${h.record.workspaceId}/channels`);
    return channels.map(channelLine).join("\n") || "No channels yet.";
  },
  async read(h, a) {
    const channel = await findChannel(h, a.channel, "read");
    const { messages } = await api<{ messages: ConversationMessage[] }>("GET", `/api/channels/${channel.id}/messages${query({ limit: a.limit ?? 30 })}`);
    return messages.length ? `#${channel.name}, oldest first:\n${messageLines(messages)}` : `#${channel.name} has no messages yet.`;
  },
  async thread(_h, a) {
    const { root, replies } = await api<{ root: ConversationMessage; replies: ConversationMessage[] }>("GET", `/api/messages/${need(a.message_id, "message_id", "thread")}/thread`);
    return messageLines([root, ...replies]);
  },
  async search(h, a) {
    const { messages } = await api<{ messages: ConversationMessage[] }>("GET", `/api/workspaces/${h.record.workspaceId}/messages/search${query({ q: need(a.q, "q", "search") })}`);
    return messages.length ? `Matches, newest first:\n${messageLines(messages)}` : `Nothing matches "${a.q}".`;
  },
  async post(h, a) {
    const channel = await findChannel(h, a.channel, "post");
    const message = await postAsAgent(h, channel, need(a.body, "body", "post"));
    return `Posted in #${channel.name} as ${message.id}.`;
  },
  async reply(h, a) {
    const target = answerTarget(h, a.message_id, "reply");
    const body = need(a.body, "body", "reply");
    const { message } = await api<{ message: ConversationMessage }>("GET", `/api/messages/${target}`);
    if (message.subjectKind !== "channel") throw new Error(`${target} is an issue comment. Answer it with \`issues comment\`.`);
    const { channel } = await api<{ channel: Channel }>("GET", `/api/channels/${message.subjectId}`);
    const posted = await postAsAgent(h, channel, body, a.in_thread === false ? undefined : target);
    return `${a.in_thread === false ? "Posted" : "Replied in the thread"} in #${channel.name} as ${posted.id}.`;
  },
  async react(h, a) {
    const target = answerTarget(h, a.message_id, "react");
    await api("POST", `/api/messages/${target}/react`, { feeling: need(a.feeling, "feeling", "react"), ...actor(h) });
    return `Reacted with ${a.feeling} to ${target}.`;
  },
  async unreact(h, a) {
    const target = need(a.message_id, "message_id", "unreact");
    await api("POST", `/api/messages/${target}/unreact`, { feeling: need(a.feeling, "feeling", "unreact"), ...actor(h) });
    return `Removed your ${a.feeling} reaction from ${target}.`;
  },
  async create(h, a) {
    const { channel } = await api<{ channel: Channel }>("POST", `/api/workspaces/${h.record.workspaceId}/channels`, {
      name: need(a.name, "name", "create"),
      purpose: a.purpose,
      kind: a.kind,
      members: a.members,
    });
    return `Created ${channelLine(channel)}`;
  },
  async update(h, a) {
    const current = await findChannel(h, a.channel, "update");
    const { channel } = await api<{ channel: Channel }>("PATCH", `/api/channels/${current.id}`, { name: a.name, purpose: a.purpose, kind: a.kind });
    return `Updated ${channelLine(channel)}`;
  },
  async archive(h, a) {
    const { channel } = await api<{ channel: Channel }>("POST", `/api/channels/${(await findChannel(h, a.channel, "archive")).id}/archive`);
    return `Archived #${channel.name}.`;
  },
  async add_member(h, a) {
    const current = await findChannel(h, a.channel, "add_member");
    const { channel } = await api<{ channel: Channel }>("POST", `/api/channels/${current.id}/members`, { agentId: need(a.agent, "agent", "add_member") });
    return `Added ${a.agent} to #${channel.name}. Members: ${channel.memberIds.join(", ")}.`;
  },
  async remove_member(h, a) {
    const current = await findChannel(h, a.channel, "remove_member");
    const { channel } = await api<{ channel: Channel }>("DELETE", `/api/channels/${current.id}/members/${encodeURIComponent(need(a.agent, "agent", "remove_member"))}`);
    return `Removed ${a.agent} from #${channel.name}. Members: ${channel.memberIds.join(", ") || "none"}.`;
  },
  pins: notBuilt("channels"),
  edit: notBuilt("channels"),
  delete: notBuilt("channels"),
  pin: notBuilt("channels"),
  resolve: notBuilt("channels"),
};

export function channelsTool(host: SessionHost): ExtensionFactory {
  return (pi) => {
    pi.registerTool(
      defineTool({
        name: "channels",
        label: "Channels",
        description:
          "Read and post in Kestrel's channels, where the crew and the owner talk outside chats. Name a channel by name (`general`) or id. Actions: `list`; `read` {channel, limit}; `thread` {message_id}; `search` {q}; `post` {channel, body}; `reply` {message_id, body, in_thread}; `react` / `unreact` {message_id, feeling}; `create` {name, purpose, kind, members}; `update` {channel, name, purpose, kind}; `archive` {channel}; `add_member` / `remove_member` {channel, agent}. Your messages are capped at 600 characters.",
        parameters: channelParams,
        async execute(_id, args) {
          return reply(await CHANNEL_HANDLERS[args.action](host, args));
        },
      }),
    );
  };
}


const ISSUE_ACTIONS = [
  "list", "get", "comments", "activity", "search", "create", "update", "comment", "delete",
  "reply", "react", "unreact", "edit_comment", "delete_comment", "list_projects", "create_project",
] as const;

const issueParams = Type.Object({
  action: stringEnum(ISSUE_ACTIONS),
  issue: Type.Optional(Type.String({ description: "An issue key like `KES-3`, or its id." })),
  title: Type.Optional(Type.String({ description: "For create and update." })),
  body: Type.Optional(Type.String({ description: "The issue description (create, update) or the comment (comment). Comments are capped at 600 characters." })),
  status: Type.Optional(stringEnum(["backlog", "todo", "in_progress", "in_review", "done", "canceled"] as const satisfies readonly IssueStatus[])),
  delegate_id: Type.Optional(Type.String({ description: "The crew id it's assigned to. For list it filters; for update, an empty string unassigns." })),
  project: Type.Optional(Type.String({ description: "A project key like `OPS`, or its id. For update, an empty string removes it." })),
  q: Type.Optional(Type.String({ description: "For list and search: text to look for." })),
  key: Type.Optional(Type.String({ description: "For create_project: a short key, a letter then up to 9 letters or digits." })),
  name: Type.Optional(Type.String({ description: "For create_project: the project name." })),
});

type IssueArgs = Static<typeof issueParams>;

async function findProject(h: SessionHost, ref: string): Promise<IssueProject> {
  const { projects } = await api<{ projects: IssueProject[] }>("GET", `/api/workspaces/${h.record.workspaceId}/issue-projects`);
  const found = projects.find((p) => p.id === ref || p.key.toLowerCase() === ref.toLowerCase());
  if (!found) throw new Error(`There's no project "${ref}".${projects.length ? ` Projects: ${projects.map((p) => p.key).join(", ")}.` : " There are no projects yet."}`);
  return found;
}

async function findIssue(h: SessionHost, ref: string | undefined, action: string): Promise<Issue> {
  const wanted = need(ref, "issue", action);
  const { issues } = await api<{ issues: Issue[] }>("GET", `/api/workspaces/${h.record.workspaceId}/issues`);
  const found = issues.find((i) => i.id === wanted || i.key.toLowerCase() === wanted.toLowerCase());
  if (!found) throw new Error(`There's no issue "${wanted}" in this workspace.`);
  return found;
}

/** An empty string clears an optional link; undefined leaves it alone. */
async function projectId(h: SessionHost, ref: string | undefined): Promise<string | null | undefined> {
  if (ref === undefined) return undefined;
  return ref === "" ? null : (await findProject(h, ref)).id;
}

const issueLine = (i: Issue) => `${i.key} [${i.status}] ${i.title}${i.assigneeId ? `, assigned to ${i.assigneeId}` : ""}`;

async function listIssues(h: SessionHost, a: IssueArgs): Promise<string> {
  const filter = { status: a.status, assigneeId: a.delegate_id, projectId: (await projectId(h, a.project || undefined)) ?? undefined, q: a.q };
  const { issues } = await api<{ issues: Issue[] }>("GET", `/api/workspaces/${h.record.workspaceId}/issues${query(filter)}`);
  return issues.length ? issues.map(issueLine).join("\n") : "No issues match.";
}

async function showIssue(h: SessionHost, a: IssueArgs): Promise<string> {
  const { issue, comments } = await api<{ issue: Issue; comments: ConversationMessage[] }>("GET", `/api/issues/${(await findIssue(h, a.issue, a.action)).id}`);
  return [issueLine(issue), issue.body, comments.length ? `Comments, oldest first:\n${messageLines(comments)}` : "No comments yet."].filter(Boolean).join("\n\n");
}

const ISSUE_HANDLERS: Record<IssueArgs["action"], (h: SessionHost, a: IssueArgs) => Promise<string>> = {
  list: listIssues,
  search: (h, a) => listIssues(h, { ...a, q: need(a.q, "q", "search") }),
  get: showIssue,
  comments: showIssue,
  async create(h, a) {
    const { issue } = await api<{ issue: Issue }>("POST", `/api/workspaces/${h.record.workspaceId}/issues`, {
      title: need(a.title, "title", "create"),
      body: a.body,
      status: a.status,
      assigneeId: a.delegate_id || undefined,
      projectId: (await projectId(h, a.project || undefined)) ?? undefined,
    });
    return `Filed ${issueLine(issue)}.`;
  },
  async update(h, a) {
    const current = await findIssue(h, a.issue, "update");
    const { issue } = await api<{ issue: Issue }>("PATCH", `/api/issues/${current.id}`, {
      title: a.title,
      body: a.body,
      status: a.status,
      assigneeId: a.delegate_id === undefined ? undefined : a.delegate_id || null,
      projectId: await projectId(h, a.project),
    });
    return `Updated ${issueLine(issue)}.`;
  },
  async comment(h, a) {
    const issue = await findIssue(h, a.issue, "comment");
    const { comment } = await api<{ comment: ConversationMessage }>("POST", `/api/issues/${issue.id}/comments`, { body: need(a.body, "body", "comment"), ...actor(h) });
    return `Commented on ${issue.key} as ${comment.id}.`;
  },
  async list_projects(h) {
    const { projects } = await api<{ projects: IssueProject[] }>("GET", `/api/workspaces/${h.record.workspaceId}/issue-projects`);
    return projects.length ? projects.map((p) => `${p.key} (${p.id}): ${p.name}`).join("\n") : "No projects yet. Issues without one get KES keys.";
  },
  async create_project(h, a) {
    const { project } = await api<{ project: IssueProject }>("POST", `/api/workspaces/${h.record.workspaceId}/issue-projects`, {
      key: need(a.key, "key", "create_project"),
      name: need(a.name, "name", "create_project"),
    });
    return `Created project ${project.key}: ${project.name}. Its issues get ${project.key}-<n> keys.`;
  },
  activity: notBuilt("issues"),
  delete: notBuilt("issues"),
  reply: notBuilt("issues"),
  react: notBuilt("issues"),
  unreact: notBuilt("issues"),
  edit_comment: notBuilt("issues"),
  delete_comment: notBuilt("issues"),
};

export function issuesTool(host: SessionHost): ExtensionFactory {
  return (pi) => {
    pi.registerTool(
      defineTool({
        name: "issues",
        label: "Issues",
        description:
          "Track work in the workspace's issues. Name an issue by key (`KES-3`) or id, and a project by key (`OPS`) or id. Actions: `list` {project, status, delegate_id, q}; `search` {q}; `get` / `comments` {issue}; `create` {title, body, status, delegate_id, project}; `update` {issue, title, body, status, delegate_id, project}; `comment` {issue, body}; `list_projects`; `create_project` {key, name}. Statuses: backlog, todo, in_progress, in_review, done, canceled.",
        parameters: issueParams,
        async execute(_id, args) {
          return reply(await ISSUE_HANDLERS[args.action](host, args));
        },
      }),
    );
  };
}
