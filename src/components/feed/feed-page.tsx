import { toast } from "sonner";
import { api } from "../../lib/api.js";
import { cn, relativeTime } from "../../lib/utils.js";
import { useActiveWorkspace, useApp } from "../../store/app.js";
import { isUnread, useChannels } from "../../store/channels.js";
import { ActorAvatar, usePeople } from "../channels/people.js";
import { ClaudeMark } from "../ui/claude-mark.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { EmptyState, Notice, Page, PageHeading, SectionHead } from "../ui/page.js";

function ClaudeConnect() {
  const auth = useApp((s) => s.auth);
  const refresh = useApp((s) => s.refreshAuth);
  if (!auth || auth.loggedIn) return null;
  return (
    <section className="k-hairline flex flex-wrap items-center gap-4 rounded-overlay px-5 py-4">
      <ClaudeMark size={36} />
      <div className="min-w-[14rem] flex-1">
        <p className="text-lead font-semibold text-foreground">{auth.installed ? "Connect your Claude subscription" : "Install Claude Code"}</p>
        <p className="mt-0.5 text-note leading-[18px] text-muted-foreground">
          {auth.installed ? "Chats can run through your installed claude CLI. Sign in once and every chat uses your own plan." : (auth.error ?? "Claude Code CLI not found.")}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="soft" size="sm" onClick={() => void refresh()}>
          <Icon name="refresh-cw" />
          Refresh
        </Button>
        {auth.installed && (
          <Button
            size="sm"
            onClick={async () => {
              try {
                const r = await api.launchClaudeLogin();
                toast.info("Sign-in opened", { description: r.message });
              } catch (e) {
                toast.error("Sign-in did not start", { description: e instanceof Error ? e.message : String(e) });
              }
            }}
          >
            Sign in with Claude
          </Button>
        )}
      </div>
    </section>
  );
}

const ROW = "k-hover-row flex w-full items-center gap-3 px-4 py-2.5 text-left outline-none focus-visible:bg-foreground/[0.04]";

export function FeedPage() {
  const ws = useActiveWorkspace();
  const openPicker = useApp((s) => s.setFolderPickerOpen);
  const openChannel = useApp((s) => s.openChannel);
  const openChat = useApp((s) => s.openChat);
  const newChat = useApp((s) => s.newChat);
  const openAgent = useApp((s) => s.openAgent);
  const chats = useApp((s) => (s.activeWorkspaceId ? s.chatList[s.activeWorkspaceId] : undefined)) ?? [];
  const channels = useChannels((s) => (ws ? s.channels[ws.id] : undefined)) ?? [];
  const { crew } = usePeople();
  const activity = useChannels((s) => s.activity);
  const seen = useChannels((s) => s.seen);

  return (
    <Page>
      <PageHeading
        title="Feed"
        sub="Talk to the crew here, or ask the lead to start and stop runs. Run milestones land in #general."
        right={
          ws && (
            <Button size="sm" onClick={() => void newChat()}>
              <Icon name="message-circle-plus" />
              New chat
            </Button>
          )
        }
      />
      <ClaudeConnect />
      {!ws ? (
        <Notice tone="info" action={<Button size="sm" variant="soft" onClick={() => openPicker(true)}>Choose folder</Button>}>
          The feed belongs to a folder. Open one and its channels, chats and crew show up here.
        </Notice>
      ) : (
        <div className="grid items-start gap-x-6 gap-y-8 @min-[64rem]:grid-cols-2">
          <section className="flex min-w-0 flex-col gap-3" aria-label="Channels">
            <SectionHead label="Channels" count={channels.length} hint="Where you and the crew talk about one topic." />
            <div className="k-hairline divide-y divide-(--hairline) overflow-hidden rounded-overlay">
              {channels.length === 0 && <p className="k-meta px-4 py-3">Loading channels…</p>}
              {channels.map((c) => {
                const unread = isUnread({ activity, seen }, c.id);
                return (
                  <button key={c.id} type="button" className={ROW} onClick={() => openChannel(c.id)}>
                    <Icon name="hash" className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className={cn("block truncate text-body text-foreground", unread ? "font-semibold" : "font-medium")}>{c.name}</span>
                      {c.purpose && <span className="k-meta block truncate">{c.purpose}</span>}
                    </span>
                    {unread && <span aria-label="Unread" className="size-1.5 rounded-full bg-primary" />}
                  </button>
                );
              })}
            </div>
          </section>
          <section className="flex min-w-0 flex-col gap-3" aria-label="Crew">
            <SectionHead label="Crew" count={crew.length} hint="The lead and its specialists. Open one for its profile and heartbeat." />
            <div className="k-hairline divide-y divide-(--hairline) overflow-hidden rounded-overlay">
              {crew.map((a) => (
                <button key={a.id} type="button" className={ROW} onClick={() => openAgent(a.id)}>
                  <ActorAvatar kind="agent" id={a.id} name={a.name} size={24} className="shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body font-medium text-foreground">{a.name}</span>
                    {a.description && <span className="k-meta block truncate">{a.description}</span>}
                  </span>
                </button>
              ))}
            </div>
          </section>
          <section className="flex min-w-0 flex-col gap-3 @min-[64rem]:col-span-2" aria-label="Chats">
            <SectionHead label="Chats" count={chats.length} hint="Your one-to-one conversations with the lead in this folder." />
            {chats.length === 0 ? (
              <section className="k-hairline rounded-overlay">
                <EmptyState icon="message-circle-plus" title="No chats in this folder yet" action={<Button size="sm" variant="soft" onClick={() => void newChat()}>Start a chat</Button>}>
                  Ask the lead to list your programs, start a run or stop one. It reports each milestone in #general.
                </EmptyState>
              </section>
            ) : (
              <div className="k-hairline divide-y divide-(--hairline) overflow-hidden rounded-overlay">
                {chats.slice(0, 10).map((c) => (
                  <button key={c.id} type="button" className={ROW} onClick={() => void openChat(c.id)}>
                    <Icon name={c.running ? "loader-2" : "message-circle"} className={cn("size-4 shrink-0 text-muted-foreground", c.running && "animate-spin")} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-body font-medium text-foreground">{c.title}</span>
                      <span className="k-meta block truncate">{c.preview || `${c.messageCount} messages`}</span>
                    </span>
                    <span className="k-meta k-num shrink-0">{relativeTime(c.updatedAt)}</span>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </Page>
  );
}
