import { create } from "zustand";
import type { Channel, ConversationMessage, Delivery } from "../../shared/types.js";
import { api } from "../lib/api.js";

export interface CrewMember {
  id: string;
  name: string;
  role: string;
  description?: string;
  /** A specialist that keeps one session per chat. */
  persistent?: boolean;
}

export const OWNER_ID = "owner";

const LS_SEEN = "kestrel:channel-seen";

function loadSeen(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(LS_SEEN) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

/**
 * The server keeps no read markers yet, so unread is a client-side signature: it changes when a channel gets a new
 * top-level message or a new reply in one of its 20 newest threads (agents answer in threads).
 */
function activityOf(messages: ConversationMessage[]): string {
  const recent = messages.slice(-20);
  return `${recent.at(-1)?.id ?? ""}:${recent.reduce((n, m) => n + m.replyCount, 0)}`;
}

interface ChannelsState {
  crew: CrewMember[];
  /** Channels per workspace, `#general` first. */
  channels: Record<string, Channel[]>;
  messages: Record<string, ConversationMessage>;
  /** Top-level message ids per channel, oldest first. */
  channelOrder: Record<string, string[]>;
  /** Reply ids per thread root, oldest first. */
  threadOrder: Record<string, string[]>;
  deliveries: Record<string, Delivery[]>;
  activity: Record<string, string>;
  seen: Record<string, string>;

  loadCrew(): Promise<void>;
  refreshChannels(workspaceId: string): Promise<void>;
  createChannel(workspaceId: string, input: { name: string; purpose: string; members: string[] }): Promise<Channel>;
  /** `viewing` marks the channel read; `limit` 20 is enough for the sidebar's unread check. */
  refreshMessages(channelId: string, opts: { viewing: boolean; limit?: number }): Promise<void>;
  refreshThread(rootId: string): Promise<void>;
  refreshDeliveries(messageIds: string[]): Promise<void>;
  post(channelId: string, body: string, parentId?: string): Promise<void>;
  toggleReaction(messageId: string, emoji: string): Promise<void>;
  markSeen(channelId: string): void;
}

export const useChannels = create<ChannelsState>((set, get) => {
  function upsert(list: ConversationMessage[]): Record<string, ConversationMessage> {
    const next = { ...get().messages };
    for (const m of list) next[m.id] = m;
    return next;
  }

  function saveSeen(seen: Record<string, string>) {
    set({ seen });
    try {
      localStorage.setItem(LS_SEEN, JSON.stringify(seen));
    } catch {
      // read state is a convenience
    }
  }

  return {
    crew: [],
    channels: {},
    messages: {},
    channelOrder: {},
    threadOrder: {},
    deliveries: {},
    activity: {},
    seen: loadSeen(),

    async loadCrew() {
      const { lead, specialists } = await api.getCrew();
      set({
        crew: [
          { id: lead.id, name: lead.name, role: "Lead" },
          ...specialists.map(({ id, name, role, description, sessionMode }) => ({ id, name, role, description, persistent: sessionMode === "persistent" })),
        ],
      });
    },

    async refreshChannels(workspaceId) {
      const { channels } = await api.listChannels(workspaceId);
      set({ channels: { ...get().channels, [workspaceId]: channels } });
    },

    async createChannel(workspaceId, input) {
      const { channel } = await api.createChannel(workspaceId, input);
      await get().refreshChannels(workspaceId);
      return channel;
    },

    async refreshMessages(channelId, { viewing, limit }) {
      const { messages } = await api.listChannelMessages(channelId, limit);
      const activity = activityOf(messages);
      const prior = get().channelOrder[channelId] ?? [];
      // A short sidebar fetch must not truncate the longer list the open channel already holds.
      const ids = limit && prior.length > messages.length ? [...new Set([...prior, ...messages.map((m) => m.id)])] : messages.map((m) => m.id);
      set({
        messages: upsert(messages),
        channelOrder: { ...get().channelOrder, [channelId]: ids },
        activity: { ...get().activity, [channelId]: activity },
      });
      if (viewing || get().seen[channelId] === undefined) saveSeen({ ...get().seen, [channelId]: activity });
    },

    async refreshThread(rootId) {
      const { root, replies } = await api.getThread(rootId);
      set({
        messages: upsert([root, ...replies]),
        threadOrder: { ...get().threadOrder, [root.id]: replies.map((r) => r.id) },
      });
    },

    async refreshDeliveries(messageIds) {
      if (!messageIds.length) return;
      const results = await Promise.all(messageIds.map((id) => api.listDeliveries(id).then((r) => [id, r.deliveries] as const)));
      set({ deliveries: { ...get().deliveries, ...Object.fromEntries(results) } });
    },

    async post(channelId, body, parentId) {
      const { message, deliveries } = await api.postChannelMessage(channelId, body, parentId);
      const s = get();
      set({
        messages: upsert([message]),
        deliveries: { ...s.deliveries, [message.id]: deliveries },
        ...(parentId
          ? { threadOrder: { ...s.threadOrder, [parentId]: [...(s.threadOrder[parentId] ?? []), message.id] } }
          : { channelOrder: { ...s.channelOrder, [channelId]: [...(s.channelOrder[channelId] ?? []), message.id] } }),
      });
      if (parentId) void get().refreshThread(parentId);
      void get().refreshMessages(channelId, { viewing: true });
    },

    async toggleReaction(messageId, emoji) {
      const current = get().messages[messageId];
      const mine = current?.reactions.some((r) => r.emoji === emoji && r.actorIds.includes(OWNER_ID));
      const { message } = mine ? await api.unreact(messageId, emoji) : await api.react(messageId, emoji);
      set({ messages: upsert([message]) });
    },

    markSeen(channelId) {
      const activity = get().activity[channelId];
      if (activity !== undefined) saveSeen({ ...get().seen, [channelId]: activity });
    },
  };
});

export function isUnread(s: Pick<ChannelsState, "activity" | "seen">, channelId: string): boolean {
  const activity = s.activity[channelId];
  const seen = s.seen[channelId];
  return activity !== undefined && seen !== undefined && activity !== seen;
}
