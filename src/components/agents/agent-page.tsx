import { useCallback, useState } from "react";
import type { TriggersPage } from "../../../shared/triggers.js";
import { api } from "../../lib/api.js";
import { useApp } from "../../store/app.js";
import { ActorAvatar, usePeople, usePoll } from "../channels/people.js";
import { Badge, Button } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { IconButton, Tooltip } from "../ui/primitives.js";
import { HeartbeatTab } from "./heartbeat.js";

// An agent's profile : a card with who the agent is, and tabs for what it keeps.
// Kestrel keeps one thing per agent so far, its heartbeat triggers.

/** How often an open profile re-reads its triggers, so wakes and errors show while the owner watches. */
const POLL_MS = 3000;

export function AgentPage({ agentId }: { agentId: string }) {
  const workspaceId = useApp((s) => s.activeWorkspaceId);
  const newChat = useApp((s) => s.newChat);
  const { crew } = usePeople();
  const agent = crew.find((a) => a.id === agentId);
  const [page, setPage] = useState<TriggersPage | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    if (!workspaceId) return;
    try {
      setPage(await api.listTriggers(workspaceId, agentId));
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [workspaceId, agentId]);
  usePoll(load, POLL_MS);

  const name = agent?.name ?? agentId;
  const isLead = agent?.role === "Lead";
  const triggers = page?.triggers ?? [];
  const wakes = triggers.reduce((n, t) => n + (t.runner?.wakesThisHour ?? 0), 0);
  const stats = [
    { label: "Heartbeat", count: triggers.length },
    { label: "Wakes this hour", count: wakes },
  ];

  return (
    <div data-agent-page={agentId} className="@container h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-6 px-4 py-7 pb-10 @min-[40rem]:px-8">
        <div className="grid items-start gap-6 @4xl:grid-cols-[300px_minmax(0,1fr)]">
          <aside className="k-wash relative h-fit overflow-hidden rounded-overlay @4xl:sticky @4xl:top-4">
            <div className="flex items-center gap-3 px-4 py-3.5">
              <ActorAvatar kind="agent" id={agentId} name={name} size={40} className="shrink-0" />
              <div className="min-w-0 flex-1">
                <h1 title={name} className="k-heading-sm truncate text-foreground">
                  {name}
                </h1>
                <p className="truncate font-mono text-micro text-muted-foreground">@{agentId}</p>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                {isLead && (
                  <Button variant="outline" size="sm" className="h-7 gap-1.5 rounded-keycap px-2.5 text-note [&_svg]:size-3.5" onClick={() => void newChat()}>
                    <Icon name="message-circle" />
                    Chat
                  </Button>
                )}
                <Tooltip content="Refresh">
                  <IconButton aria-label="Refresh agent profile" className="size-7" onClick={() => void load()}>
                    <Icon name="refresh-cw" className="size-3.5" />
                  </IconButton>
                </Tooltip>
              </div>
            </div>
            <div className="grid grid-cols-2 border-t border-border/60">
              {stats.map((s, i) => (
                <div key={s.label} className={`flex min-w-0 flex-col items-center gap-px py-2 ${i > 0 ? "border-l border-border/60" : ""}`}>
                  <span className="text-body font-semibold k-num text-foreground">{s.count}</span>
                  <span className="max-w-full truncate px-1 text-micro text-muted-foreground">{s.label}</span>
                </div>
              ))}
            </div>
            <section className="flex flex-col gap-2 border-t border-border/60 px-4 py-3">
              <h2 className="text-micro font-medium text-muted-foreground">About</h2>
              {agent?.description && <p className="text-body leading-5 text-foreground/85">{agent.description}</p>}
              <div className="flex flex-wrap gap-1.5">
                <Badge>{agent?.role ?? "Agent"}</Badge>
                {!isLead && <Badge>{agent?.persistent ? "One session per chat" : "Fresh session per job"}</Badge>}
              </div>
            </section>
          </aside>
          <div className="min-w-0">
            <div role="tablist" aria-label="What this agent keeps" className="hide-scrollbar flex items-end gap-1 overflow-x-auto border-b border-border/60">
              <button
                type="button"
                role="tab"
                aria-selected
                data-state="active"
                className="group relative inline-flex h-11 cursor-pointer items-center whitespace-nowrap px-1 font-sans text-lead font-semibold text-foreground outline-none"
              >
                <span className="flex items-center gap-2 rounded-keycap px-2 py-1 transition-colors duration-150 ease-out-soft group-hover:bg-foreground/[0.05]">
                  <Icon name="heart-pulse" className="size-4 text-foreground" />
                  Heartbeat
                  {triggers.length > 0 && (
                    <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full border border-foreground/[0.06] bg-foreground/[0.07] px-1.5 text-micro font-medium k-num text-foreground/75">
                      {triggers.length}
                    </span>
                  )}
                </span>
                <span aria-hidden className="absolute inset-x-1 bottom-0 h-[2px] rounded-full bg-foreground" />
              </button>
            </div>
            <div className="pt-4">
              {error && (
                <div role="alert" className="mb-3 rounded-plate border border-fault/25 bg-fault/[0.06] px-3 py-2 text-note text-fault-ink">
                  Could not load the heartbeat: {error}
                </div>
              )}
              {workspaceId && <HeartbeatTab workspaceId={workspaceId} agentId={agentId} agentName={name} page={page} reload={load} />}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
