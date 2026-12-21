import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Channel, ConversationMessage } from "../../../shared/types.js";
import { useApp } from "../../store/app.js";
import { OWNER_ID, useChannels } from "../../store/channels.js";
import { Icon } from "../ui/icon.js";
import { IconButton, Menu, MenuContent, MenuLabel, MenuTrigger, Tooltip } from "../ui/primitives.js";
import { ChannelComposer } from "./composer.js";
import { continues, DaySeparator, dayLabel, MessageRow } from "./message.js";
import { isActive } from "./outcomes.js";
import { ActorAvatar, type People, usePeople, usePoll } from "./people.js";

// Channel page .

const NO_IDS: string[] = [];
/** Owner messages whose delivery status is tracked; older ones have long settled. */
const TRACKED = 30;

function useMessages(ids: string[]): ConversationMessage[] {
  const byId = useChannels((s) => s.messages);
  return useMemo(() => ids.flatMap((id) => byId[id] ?? []), [ids, byId]);
}

function ChannelHeader({ channel, people }: { channel: Channel; people: People }) {
  const members = channel.memberIds.map((id) => ({ id, name: people.nameOf("agent", id) }));
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border/60 bg-surface-1 px-3 @min-[40rem]:px-5">
      <span className="k-plate-soft grid size-[22px] shrink-0 place-items-center rounded-chip text-foreground/70">
        <Icon name="hash" size={14} />
      </span>
      <h1 className="k-heading-lg min-w-0 shrink-0 truncate text-foreground">{channel.name}</h1>
      {channel.purpose && (
        <span title={channel.purpose} className="hidden min-w-0 truncate border-l border-border/60 pl-2 text-body text-muted-foreground @min-[40rem]:block">
          {channel.purpose}
        </span>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <Menu>
          <Tooltip content="People and agents">
            <MenuTrigger asChild>
              <button
                type="button"
                aria-label={`${members.length + 1} people and agents in this channel`}
                className="relative flex h-9 min-w-9 items-center gap-1.5 rounded-keycap px-2 text-muted-foreground outline-none transition-[background-color,color,transform] duration-150 ease-out-soft hover:bg-foreground/[0.05] hover:text-foreground focus-visible:bg-foreground/[0.05] active:scale-[0.97] data-[state=open]:bg-foreground/[0.05]"
              >
                <span className="hidden -space-x-1.5 @min-[40rem]:flex">
                  {members.slice(0, 3).map((m) => (
                    <span key={m.id} className="rounded-[30%] ring-2 ring-surface-1">
                      <ActorAvatar kind="agent" id={m.id} name={m.name} size={22} />
                    </span>
                  ))}
                </span>
                <span className="text-body font-medium k-num">{members.length + 1}</span>
              </button>
            </MenuTrigger>
          </Tooltip>
          <MenuContent align="end" className="w-60">
            <MenuLabel>In #{channel.name}</MenuLabel>
            <div className="flex min-h-9 items-center gap-2.5 px-2.5 text-body text-foreground/80">
              <ActorAvatar kind="human" id={OWNER_ID} name="You" size={20} />
              <span className="flex-1">You</span>
            </div>
            {members.map((m) => (
              <div key={m.id} className="flex min-h-9 items-center gap-2.5 px-2.5 text-body text-foreground/80">
                <ActorAvatar kind="agent" id={m.id} name={m.name} size={20} />
                <span className="min-w-0 flex-1 truncate">{m.name}</span>
                <span className="text-note text-muted-foreground">Agent</span>
              </div>
            ))}
          </MenuContent>
        </Menu>
      </div>
    </header>
  );
}

function ChannelIntro({ channel }: { channel: Channel }) {
  return (
    <div className="px-5 pb-4 pt-8">
      <div className="flex items-center gap-4">
        <span className="k-plate-soft grid size-[52px] shrink-0 place-items-center rounded-overlay text-foreground/70">
          <Icon name="hash" size={26} />
        </span>
        <div className="min-w-0">
          <h2 className="k-heading-xl truncate text-foreground">{channel.name}</h2>
          <p className="mt-0.5 max-w-[60ch] text-lead leading-6 text-muted-foreground">{channel.purpose || "Steer the crew from this channel."}</p>
        </div>
      </div>
    </div>
  );
}

function useStickToBottom(lastId: string | undefined) {
  const ref = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [lastId]);
  const onScroll = () => {
    const el = ref.current;
    if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };
  return { ref, onScroll };
}

function ThreadPanel({ channel, rootId, people, onClose }: { channel: Channel; rootId: string; people: People; onClose: () => void }) {
  const root = useChannels((s) => s.messages[rootId]);
  const replies = useMessages(useChannels((s) => s.threadOrder[rootId]) ?? NO_IDS);
  const deliveries = useChannels((s) => s.deliveries);
  const post = useChannels((s) => s.post);
  const toggleReaction = useChannels((s) => s.toggleReaction);
  const list = useStickToBottom(replies.at(-1)?.id);
  useEffect(() => {
    void useChannels.getState().refreshThread(rootId);
  }, [rootId]);

  return (
    <aside
      aria-label={`Thread in #${channel.name}`}
      className="absolute inset-0 z-20 flex h-full w-full shrink-0 animate-rise-in flex-col bg-surface-1 @min-[48rem]/channel:relative @min-[48rem]/channel:inset-auto @min-[48rem]/channel:w-[400px] @min-[48rem]/channel:max-w-[calc(100%-24rem)] @min-[48rem]/channel:border-l @min-[48rem]/channel:border-border/60"
    >
      <header className="k-bar flex shrink-0 items-center gap-3 border-b border-border pl-5 pr-3">
        <span className="k-heading-lg text-foreground">Thread</span>
        <span className="min-w-0 truncate text-body text-muted-foreground">#{channel.name}</span>
        <span className="ml-auto" />
        <IconButton aria-label="Close thread" onClick={onClose}>
          <Icon name="x" className="size-4" />
        </IconButton>
      </header>
      <div ref={list.ref} onScroll={list.onScroll} className="min-h-0 flex-1 overflow-y-auto pb-3 pt-1">
        {!root ? (
          <p className="p-5 text-body text-muted-foreground">Loading thread…</p>
        ) : (
          <>
            <MessageRow
              message={root}
              people={people}
              deliveries={root.actorKind === "human" ? deliveries[root.id] : undefined}
              onReact={(e) => void toggleReaction(root.id, e)}
            />
            {replies.length > 0 && (
              <div className="flex items-center gap-3 px-5 py-2">
                <span className="text-note font-medium k-num text-muted-foreground">
                  {replies.length} {replies.length === 1 ? "reply" : "replies"}
                </span>
                <span className="h-px flex-1 bg-border" />
              </div>
            )}
            {replies.map((m, i) => (
              <MessageRow
                key={m.id}
                message={m}
                people={people}
                continued={continues(replies[i - 1], m)}
                deliveries={m.actorKind === "human" ? deliveries[m.id] : undefined}
                onReact={(e) => void toggleReaction(m.id, e)}
              />
            ))}
          </>
        )}
      </div>
      <div className="shrink-0 px-3 pb-4 pt-1">
        <ChannelComposer crew={people.crew} placeholder="Write a thread reply…" autoFocusKey={rootId} onSubmit={(body) => post(channel.id, body, rootId)} />
      </div>
    </aside>
  );
}

export function ChannelPage({ channelId }: { channelId: string }) {
  const workspaceId = useApp((s) => s.activeWorkspaceId);
  const channel = useChannels((s) => (workspaceId ? s.channels[workspaceId]?.find((c) => c.id === channelId) : undefined));
  const messages = useMessages(useChannels((s) => s.channelOrder[channelId]) ?? NO_IDS);
  const threadOrder = useChannels((s) => s.threadOrder);
  const byId = useChannels((s) => s.messages);
  const deliveries = useChannels((s) => s.deliveries);
  const post = useChannels((s) => s.post);
  const toggleReaction = useChannels((s) => s.toggleReaction);
  const people = usePeople();
  const [threadId, setThreadId] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const list = useStickToBottom(messages.at(-1)?.id);

  const tracked = useMemo(() => {
    const ids = messages.filter((m) => m.actorKind === "human").slice(-TRACKED).map((m) => m.id);
    for (const id of threadId ? (threadOrder[threadId] ?? []) : []) if (byId[id]?.actorKind === "human") ids.push(id);
    if (threadId && byId[threadId]?.actorKind === "human") ids.push(threadId);
    return ids;
  }, [messages, threadId, threadOrder, byId]);
  const busy = tracked.some((id) => deliveries[id]?.some(isActive));

  const poll = useCallback(async () => {
    const s = useChannels.getState();
    try {
      await Promise.all([
        workspaceId && !channel ? s.refreshChannels(workspaceId) : null,
        s.refreshMessages(channelId, { viewing: true }),
        threadId ? s.refreshThread(threadId) : null,
      ]);
      setFailed(false);
    } catch {
      setFailed(true);
    }
    const known = useChannels.getState().deliveries;
    await s.refreshDeliveries(tracked.filter((id) => !known[id] || known[id].some(isActive)));
  }, [channelId, threadId, tracked, workspaceId, channel]);
  usePoll(poll, busy ? 1500 : 4000);

  if (!channel) {
    return (
      <div className="flex h-full animate-appear flex-col items-center justify-center gap-4" role="status">
        <Icon name="loader-2" size={22} className="animate-spin text-muted-foreground" />
        <span className="text-body text-muted-foreground">Opening channel…</span>
      </div>
    );
  }

  return (
    <div className="relative flex h-full min-h-0 bg-surface-1 @container/channel">
      <section className="flex min-w-0 flex-1 flex-col">
        <ChannelHeader channel={channel} people={people} />
        {failed && (
          <div role="status" className="mx-5 mt-2 rounded-plate border border-frontier/20 bg-frontier/[0.07] px-4 py-3 text-body leading-5 text-foreground/80">
            Messages could not load. Trying again in a few seconds.
          </div>
        )}
        <div ref={list.ref} onScroll={list.onScroll} className="min-h-0 flex-1 overflow-y-auto pb-4">
          <div className="mx-auto w-full max-w-[820px]">
            <ChannelIntro channel={channel} />
            {messages.map((m, i) => {
              const prev = messages[i - 1];
              const newDay = !prev || dayLabel(prev.createdAt) !== dayLabel(m.createdAt);
              return (
                <Fragment key={m.id}>
                  {newDay && <DaySeparator label={dayLabel(m.createdAt)} />}
                  <MessageRow
                    message={m}
                    people={people}
                    continued={!newDay && continues(prev, m)}
                    replies={(threadOrder[m.id] ?? NO_IDS).flatMap((id) => byId[id] ?? [])}
                    deliveries={m.actorKind === "human" ? deliveries[m.id] : undefined}
                    onOpenThread={() => setThreadId(m.id)}
                    onReact={(e) => void toggleReaction(m.id, e)}
                  />
                </Fragment>
              );
            })}
          </div>
        </div>
        <div className="shrink-0 px-5 pb-4 pt-1">
          <div className="mx-auto w-full max-w-[820px]">
            <ChannelComposer crew={people.crew} placeholder={`Brief the crew in #${channel.name}…`} autoFocusKey={channelId} onSubmit={(body) => post(channelId, body)} />
          </div>
        </div>
      </section>
      {threadId && <ThreadPanel key={threadId} channel={channel} rootId={threadId} people={people} onClose={() => setThreadId(null)} />}
    </div>
  );
}
