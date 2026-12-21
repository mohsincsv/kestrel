import { motion } from "motion/react";
import { type FormEvent, useEffect, useState } from "react";
import type { Channel } from "../../../shared/types.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { isUnread, useChannels } from "../../store/channels.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { Dialog, DialogContent, Menu, MenuContent, MenuItem, MenuTrigger, NAV_SPRING, Tooltip } from "../ui/primitives.js";
import { ActorAvatar, usePeople, usePoll } from "./people.js";

// Sidebar "Channels" section and the create-channel dialog.

const NO_CHANNELS: Channel[] = [];

/** kestrel-api's channel slug rule, so the dialog can show the name the channel will get. */
function channelSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function ChannelRow({ channel, active, unread }: { channel: Channel; active: boolean; unread: boolean }) {
  const openChannel = useApp((s) => s.openChannel);
  const markSeen = useChannels((s) => s.markSeen);
  return (
    <div className="group/row relative flex animate-fade-in items-center" data-channel-row={channel.name}>
      {active ? (
        <motion.span layoutId="nav-pill" className="k-plate-soft pointer-events-none absolute inset-x-2 inset-y-0 rounded-keycap" transition={NAV_SPRING} />
      ) : (
        <span className="pointer-events-none absolute inset-x-2 inset-y-0 rounded-keycap transition-colors duration-150 group-hover/row:bg-foreground/[0.04]" />
      )}
      {unread && <span aria-label="Unread" className="absolute left-[17px] top-1/2 size-1.5 -translate-y-1/2 rounded-full bg-primary" />}
      <button
        type="button"
        onClick={() => openChannel(channel.id)}
        title={channel.purpose || `#${channel.name}`}
        aria-current={active ? "page" : undefined}
        className="relative flex k-row min-w-0 flex-1 cursor-pointer items-center gap-2 pl-4.5 pr-4.5 text-left outline-none"
      >
        <Icon
          name="hash"
          className={cn("size-4 shrink-0 transition-[color,transform] duration-200 group-hover/row:scale-110 group-hover/row:text-foreground/80", active ? "text-foreground" : "text-muted-foreground")}
        />
        <span
          className={cn(
            "min-w-0 flex-1 truncate font-sans text-body transition-colors group-hover/row:text-foreground",
            active || unread ? "font-medium text-foreground" : "text-foreground/80",
            unread && "font-semibold",
          )}
        >
          {channel.name}
        </span>
      </button>
      <Menu>
        <MenuTrigger asChild>
          <button
            type="button"
            aria-label={`Actions for #${channel.name}`}
            className="absolute right-3 flex k-row w-6 shrink-0 items-center justify-center text-muted-foreground opacity-0 outline-none transition-opacity duration-150 hover:text-foreground focus-visible:opacity-100 group-hover/row:opacity-100 data-[state=open]:opacity-100"
          >
            <Icon name="ellipsis" className="size-4" />
          </button>
        </MenuTrigger>
        <MenuContent align="start" side="right" className="w-44">
          <MenuItem onSelect={() => openChannel(channel.id)}>
            <Icon name="hash" />
            Open channel
          </MenuItem>
          <MenuItem disabled={!unread} onSelect={() => markSeen(channel.id)}>
            <Icon name="check-check" />
            Mark as read
          </MenuItem>
        </MenuContent>
      </Menu>
    </div>
  );
}

export function ChannelRows({ workspaceId }: { workspaceId: string }) {
  const channels = useChannels((s) => s.channels[workspaceId]) ?? NO_CHANNELS;
  const activity = useChannels((s) => s.activity);
  const seen = useChannels((s) => s.seen);
  const view = useApp((s) => s.view);
  const openId = view.kind === "channel" ? view.channelId : null;

  usePoll(async () => {
    const s = useChannels.getState();
    await s.refreshChannels(workspaceId);
    const open = useApp.getState().view;
    const others = (useChannels.getState().channels[workspaceId] ?? []).filter((c) => !(open.kind === "channel" && open.channelId === c.id));
    await Promise.all(others.map((c) => s.refreshMessages(c.id, { viewing: false, limit: 20 })));
  }, 15_000);

  if (channels.length === 0) return <p className="mx-2 px-2.5 py-1.5 text-body text-muted-foreground">Loading channels…</p>;
  return (
    <>
      {channels.map((c) => (
        <ChannelRow key={c.id} channel={c} active={c.id === openId} unread={c.id !== openId && isUnread({ activity, seen }, c.id)} />
      ))}
    </>
  );
}

function NewChannelDialog({ workspaceId, open, onOpenChange }: { workspaceId: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { crew } = usePeople();
  const createChannel = useChannels((s) => s.createChannel);
  const openChannel = useApp((s) => s.openChannel);
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const slug = channelSlug(name);

  // A new channel starts with the whole crew listening, as kestrel-api does when no members are given.
  useEffect(() => {
    if (open) {
      setName("");
      setPurpose("");
      setMembers(crew.map((a) => a.id));
      setError("");
    }
  }, [open, crew]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!slug || busy) return;
    setBusy(true);
    setError("");
    try {
      const channel = await createChannel(workspaceId, { name: slug, purpose: purpose.trim(), members });
      onOpenChange(false);
      openChannel(channel.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The channel could not be created.");
    } finally {
      setBusy(false);
    }
  }

  const input =
    "flex k-row w-full rounded-keycap border border-border bg-surface-1 px-3 py-1.5 text-body text-foreground shadow-recess transition-[border-color,box-shadow] duration-150 ease-out-soft placeholder:text-muted-foreground/70 hover:border-border-strong focus-visible:border-border-strong focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-45";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Create a channel" description="Channels are where you and your agents talk about one topic.">
        <form className="space-y-4" onSubmit={(e) => void submit(e)}>
          <label className="block">
            <span className="mb-1.5 block text-body font-medium text-foreground">Name</span>
            <input autoFocus aria-label="Channel name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. eval-results" disabled={busy} className={input} />
            {name && slug !== name.trim() && (
              <span className="mt-1.5 block text-note leading-5 text-muted-foreground">
                Will be created as <span className="font-mono">#{slug || "…"}</span>
              </span>
            )}
          </label>
          <label className="block">
            <span className="mb-1.5 block text-body font-medium text-foreground">Purpose</span>
            <input aria-label="Channel purpose" value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="e.g. results only, numbers and links" disabled={busy} className={input} />
            <span className="mt-1.5 block text-note leading-5 text-muted-foreground">Agents match this tone. A memes channel can be playful; a results channel stays to the point.</span>
          </label>
          <div>
            <span className="mb-1.5 block text-body font-medium text-foreground">Agents</span>
            <div className="-mx-2 max-h-64 overflow-y-auto">
              {crew.map((a) => {
                const on = members.includes(a.id);
                return (
                  <button
                    key={a.id}
                    type="button"
                    role="checkbox"
                    aria-checked={on}
                    disabled={busy}
                    onClick={() => setMembers((m) => (on ? m.filter((x) => x !== a.id) : [...m, a.id]))}
                    className={cn(
                      "relative flex min-h-11 w-full items-center gap-3 rounded-keycap px-2.5 py-2 text-left outline-none transition-colors duration-150 ease-out-soft hover:bg-foreground/[0.04] focus-visible:bg-foreground/[0.04] disabled:opacity-50",
                      on && "bg-foreground/[0.05]",
                    )}
                  >
                    <ActorAvatar kind="agent" id={a.id} name={a.name} size={24} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-body text-foreground/85">{a.name}</span>
                      <span className="block truncate font-sans text-note text-muted-foreground">{a.role}</span>
                    </span>
                    <span className={cn("grid size-4 shrink-0 place-items-center rounded-chip border transition-colors duration-150 ease-out-soft", on ? "border-primary bg-primary text-primary-foreground shadow-elev-1" : "border-border-strong")}>
                      {on && <Icon name="check" weight="bold" className="size-3" />}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          {error && (
            <p role="alert" className="break-words font-sans text-body text-fault-ink">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy || !slug}>
              Create channel
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function NewChannelButton({ workspaceId }: { workspaceId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Tooltip content="New channel">
        <button
          type="button"
          aria-label="New channel"
          onClick={() => setOpen(true)}
          className="group/add flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
        >
          <Icon name="plus" className="size-[13px] transition-transform duration-200 group-hover/add:rotate-90" />
        </button>
      </Tooltip>
      <NewChannelDialog workspaceId={workspaceId} open={open} onOpenChange={setOpen} />
    </>
  );
}
