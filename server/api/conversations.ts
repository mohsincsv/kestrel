import type {
  ActorKind,
  Channel,
  ChannelKind,
  ConversationMessage,
  Feeling,
  MessageReaction,
  SubjectKind,
} from "../../shared/types.js";
import { leadName, readRoster } from "../engine/crew.js";
import { ApiError, db, newId, now, transaction } from "./db.js";

/** MAX_MESSAGE_CHARS: the cap on every agent-authored message body. */
const MAX_AGENT_BODY = 600;

export interface Actor {
  kind: ActorKind;
  id: string;
}

export const OWNER: Actor = { kind: "human", id: "owner" };

export const FEELING_EMOJI: Record<Feeling, string> = {
  playful: "😜",
  gratitude: "🙏",
  love: "❤️",
  laughter: "😂",
  agree: "👍",
  celebrate: "🎉",
  looking: "👀",
  done: "✅",
};

const GENERAL_PURPOSE = "The whole crew is here. Post anything; whoever it fits picks it up, and @name asks someone directly.";

function crewIds(): string[] {
  const roster = readRoster();
  return [roster.lead.id, ...roster.specialists.map((s) => s.id)];
}

export function isCrewMember(id: string): boolean {
  return crewIds().includes(id);
}

/** Roster ids named as `@id` or `@name` (the lead also answers to its configured name), in first-mention order. */
export function parseMentions(body: string): string[] {
  const roster = readRoster();
  const byHandle = new Map<string, string>();
  for (const agent of [{ id: roster.lead.id, name: leadName() }, ...roster.specialists]) {
    byHandle.set(agent.id.toLowerCase(), agent.id);
    byHandle.set(agent.name.toLowerCase(), agent.id);
  }
  const ids = [...body.matchAll(/@([\w-]+)/g)].map((m) => byHandle.get(m[1].toLowerCase()));
  return [...new Set(ids.filter((id): id is string => Boolean(id)))];
}


interface ChannelRow {
  id: string;
  workspace_id: string;
  name: string;
  purpose: string;
  kind: ChannelKind;
  is_general: number;
  archived_at: string | null;
  created_at: string;
}

function toChannel(row: ChannelRow): Channel {
  const members = db.prepare("SELECT agent_id FROM channel_members WHERE channel_id = ? ORDER BY rowid").all(row.id) as Array<{ agent_id: string }>;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    purpose: row.purpose,
    kind: row.kind,
    isGeneral: row.is_general === 1,
    archivedAt: row.archived_at,
    memberIds: members.map((m) => m.agent_id),
    createdAt: row.created_at,
  };
}

function channelSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (!slug) throw new ApiError(400, "Channel name is required");
  return slug;
}

function addMembers(channelId: string, agentIds: string[]): void {
  const insert = db.prepare("INSERT OR IGNORE INTO channel_members (channel_id, agent_id, created_at) VALUES (?, ?, ?)");
  for (const agentId of agentIds) insert.run(channelId, agentId, now());
}

/** Creates the workspace's #general on first use and keeps every crew member in it. */
export function ensureGeneral(workspaceId: string): void {
  transaction(() => {
    let row = db.prepare("SELECT id FROM channels WHERE workspace_id = ? AND is_general = 1").get(workspaceId) as { id: string } | undefined;
    if (!row) {
      row = { id: newId("ch") };
      db.prepare("INSERT INTO channels (id, workspace_id, name, purpose, kind, is_general, created_at) VALUES (?, ?, 'general', ?, 'public', 1, ?)").run(
        row.id,
        workspaceId,
        GENERAL_PURPOSE,
        now(),
      );
    }
    addMembers(row.id, crewIds());
  });
}

export function listChannels(workspaceId: string, includeArchived: boolean): Channel[] {
  const rows = db
    .prepare(`SELECT * FROM channels WHERE workspace_id = ? ${includeArchived ? "" : "AND archived_at IS NULL"} ORDER BY is_general DESC, name`)
    .all(workspaceId) as unknown as ChannelRow[];
  return rows.map(toChannel);
}

export function getChannel(id: string): Channel {
  const row = db.prepare("SELECT * FROM channels WHERE id = ?").get(id) as ChannelRow | undefined;
  if (!row) throw new ApiError(404, `Channel ${id} not found`);
  return toChannel(row);
}

function assertNameFree(workspaceId: string, name: string, exceptId = ""): void {
  if (db.prepare("SELECT 1 FROM channels WHERE workspace_id = ? AND name = ? AND id != ?").get(workspaceId, name, exceptId)) {
    throw new ApiError(409, `Channel #${name} already exists`);
  }
}

export function createChannel(workspaceId: string, input: { name: string; purpose?: string; kind?: ChannelKind; members?: string[] }): Channel {
  return transaction(() => {
    const name = channelSlug(input.name);
    assertNameFree(workspaceId, name);
    const id = newId("ch");
    db.prepare("INSERT INTO channels (id, workspace_id, name, purpose, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      id,
      workspaceId,
      name,
      input.purpose?.trim() ?? "",
      input.kind ?? "public",
      now(),
    );
    addMembers(id, input.members ?? crewIds());
    return getChannel(id);
  });
}

export function updateChannel(id: string, patch: { name?: string; purpose?: string; kind?: ChannelKind }): Channel {
  return transaction(() => {
    const channel = getChannel(id);
    const name = patch.name === undefined ? channel.name : channelSlug(patch.name);
    if (channel.isGeneral && name !== channel.name) throw new ApiError(400, "#general cannot be renamed");
    assertNameFree(channel.workspaceId, name, id);
    db.prepare("UPDATE channels SET name = ?, purpose = ?, kind = ? WHERE id = ?").run(name, patch.purpose?.trim() ?? channel.purpose, patch.kind ?? channel.kind, id);
    return getChannel(id);
  });
}

export function archiveChannel(id: string): Channel {
  const channel = getChannel(id);
  if (channel.isGeneral) throw new ApiError(400, "#general cannot be archived");
  db.prepare("UPDATE channels SET archived_at = COALESCE(archived_at, ?) WHERE id = ?").run(now(), id);
  return getChannel(id);
}

export function addMember(id: string, agentId: string): Channel {
  getChannel(id);
  addMembers(id, [agentId]);
  return getChannel(id);
}

export function removeMember(id: string, agentId: string): Channel {
  if (getChannel(id).isGeneral) throw new ApiError(400, "Every crew member stays in #general");
  db.prepare("DELETE FROM channel_members WHERE channel_id = ? AND agent_id = ?").run(id, agentId);
  return getChannel(id);
}


interface MessageRow {
  id: string;
  workspace_id: string;
  subject_kind: SubjectKind;
  subject_id: string;
  parent_id: string | null;
  actor_kind: ActorKind;
  actor_id: string;
  body: string;
  mentions_json: string;
  resolved_at: string | null;
  created_at: string;
}

function hydrate(rows: MessageRow[]): ConversationMessage[] {
  if (rows.length === 0) return [];
  const ids = JSON.stringify(rows.map((r) => r.id));
  const reactions = db
    .prepare("SELECT message_id, emoji, actor_id FROM reactions WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY rowid")
    .all(ids) as Array<{ message_id: string; emoji: string; actor_id: string }>;
  const counts = db
    .prepare("SELECT parent_id, COUNT(*) AS n FROM messages WHERE parent_id IN (SELECT value FROM json_each(?)) GROUP BY parent_id")
    .all(ids) as Array<{ parent_id: string; n: number }>;
  const replyCount = new Map(counts.map((c) => [c.parent_id, c.n]));
  return rows.map((row) => {
    const grouped: MessageReaction[] = [];
    for (const r of reactions) {
      if (r.message_id !== row.id) continue;
      const group = grouped.find((g) => g.emoji === r.emoji);
      if (group) group.actorIds.push(r.actor_id);
      else grouped.push({ emoji: r.emoji, actorIds: [r.actor_id] });
    }
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      subjectKind: row.subject_kind,
      subjectId: row.subject_id,
      parentId: row.parent_id,
      actorKind: row.actor_kind,
      actorId: row.actor_id,
      body: row.body,
      mentions: JSON.parse(row.mentions_json) as string[],
      reactions: grouped,
      replyCount: replyCount.get(row.id) ?? 0,
      resolvedAt: row.resolved_at,
      createdAt: row.created_at,
    };
  });
}

function messageRows(sql: string, ...params: Array<string | number>): MessageRow[] {
  return db.prepare(sql).all(...params) as unknown as MessageRow[];
}

export function getMessage(id: string): ConversationMessage {
  const [message] = hydrate(messageRows("SELECT * FROM messages WHERE id = ?", id));
  if (!message) throw new ApiError(404, `Message ${id} not found`);
  return message;
}

export interface NewMessage {
  workspaceId: string;
  subjectKind: SubjectKind;
  subjectId: string;
  parentId: string | null;
  actor: Actor;
  body: string;
}

/** A reply to a reply joins the root's thread. */
export function insertMessage(input: NewMessage): ConversationMessage {
  const body = input.body.trim();
  if (!body) throw new ApiError(400, "Message body is required");
  if (input.actor.kind === "agent" && body.length > MAX_AGENT_BODY) {
    throw new ApiError(400, `Agent messages are capped at ${MAX_AGENT_BODY} characters (got ${body.length})`);
  }
  let parentId: string | null = null;
  if (input.parentId) {
    const parent = getMessage(input.parentId);
    if (parent.subjectKind !== input.subjectKind || parent.subjectId !== input.subjectId) {
      throw new ApiError(400, `Message ${parent.id} belongs to another ${parent.subjectKind}`);
    }
    parentId = parent.parentId ?? parent.id;
  }
  const id = newId("msg");
  db.prepare(
    "INSERT INTO messages (id, workspace_id, subject_kind, subject_id, parent_id, actor_kind, actor_id, body, mentions_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, input.workspaceId, input.subjectKind, input.subjectId, parentId, input.actor.kind, input.actor.id, body, JSON.stringify(parseMentions(body)), now());
  return getMessage(id);
}

/** A line from the lead in the workspace's #general that wakes nobody: unlike a post, it creates no deliveries. */
export function postFeedNote(workspaceId: string, body: string): ConversationMessage {
  ensureGeneral(workspaceId);
  const general = listChannels(workspaceId, false).find((c) => c.isGeneral);
  if (!general) throw new ApiError(404, "This workspace has no #general");
  return insertMessage({ workspaceId, subjectKind: "channel", subjectId: general.id, parentId: null, actor: { kind: "agent", id: readRoster().lead.id }, body });
}

/** Top-level messages of a channel or issue, oldest first; `before` pages back from a message id. */
export function listTopLevel(subjectKind: SubjectKind, subjectId: string, opts: { limit: number; before?: string }): ConversationMessage[] {
  const rows = messageRows(
    `SELECT * FROM messages WHERE subject_kind = ? AND subject_id = ? AND parent_id IS NULL
     ${opts.before ? "AND rowid < (SELECT rowid FROM messages WHERE id = ?)" : ""}
     ORDER BY rowid DESC LIMIT ?`,
    ...[subjectKind, subjectId, ...(opts.before ? [opts.before] : []), opts.limit],
  );
  return hydrate(rows.reverse());
}

export function listAll(subjectKind: SubjectKind, subjectId: string): ConversationMessage[] {
  return hydrate(messageRows("SELECT * FROM messages WHERE subject_kind = ? AND subject_id = ? ORDER BY rowid", subjectKind, subjectId));
}

export function thread(id: string): { root: ConversationMessage; replies: ConversationMessage[] } {
  const message = getMessage(id);
  const root = message.parentId ? getMessage(message.parentId) : message;
  return { root, replies: hydrate(messageRows("SELECT * FROM messages WHERE parent_id = ? ORDER BY rowid", root.id)) };
}

/** What an agent sees around `message`: its thread up to it, or the channel's top-level messages up to it. */
export function recentContext(message: ConversationMessage, limit = 20): ConversationMessage[] {
  const upTo = "rowid <= (SELECT rowid FROM messages WHERE id = ?)";
  const rows = message.parentId
    ? messageRows(`SELECT * FROM messages WHERE (id = ? OR parent_id = ?) AND ${upTo} ORDER BY rowid DESC LIMIT ?`, message.parentId, message.parentId, message.id, limit)
    : messageRows(
        `SELECT * FROM messages WHERE subject_kind = ? AND subject_id = ? AND parent_id IS NULL AND ${upTo} ORDER BY rowid DESC LIMIT ?`,
        message.subjectKind,
        message.subjectId,
        message.id,
        limit,
      );
  return hydrate(rows.reverse());
}

export function searchMessages(workspaceId: string, q: string, limit: number): ConversationMessage[] {
  const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return hydrate(messageRows("SELECT * FROM messages WHERE workspace_id = ? AND body LIKE ? ESCAPE '\\' ORDER BY rowid DESC LIMIT ?", workspaceId, pattern, limit));
}


export function addReaction(messageId: string, actor: Actor, emoji: string): ConversationMessage {
  getMessage(messageId);
  db.prepare("INSERT OR IGNORE INTO reactions (message_id, actor_kind, actor_id, emoji, created_at) VALUES (?, ?, ?, ?, ?)").run(messageId, actor.kind, actor.id, emoji, now());
  return getMessage(messageId);
}

export function removeReaction(messageId: string, actor: Actor, emoji: string): ConversationMessage {
  getMessage(messageId);
  db.prepare("DELETE FROM reactions WHERE message_id = ? AND actor_id = ? AND emoji = ?").run(messageId, actor.id, emoji);
  return getMessage(messageId);
}
