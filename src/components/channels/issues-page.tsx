import { type FormEvent, useState } from "react";
import type { Issue, IssueStatus } from "../../../shared/types.js";
import { api } from "../../lib/api.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "../ui/primitives.js";
import { ActorAvatar, type People, usePeople, usePoll } from "./people.js";

// A minimal issue list : key, title, status and assignee cells.

const STATUS: Record<IssueStatus, { label: string; icon: string; tone: string }> = {
  backlog: { label: "Backlog", icon: "circle-dashed", tone: "text-foreground/40" },
  todo: { label: "Todo", icon: "circle", tone: "text-foreground/55" },
  in_progress: { label: "In progress", icon: "circle-dot", tone: "text-frontier-ink" },
  in_review: { label: "In review", icon: "eye", tone: "text-frontier-ink" },
  done: { label: "Done", icon: "check", tone: "text-verifier-ink" },
  canceled: { label: "Canceled", icon: "circle-x", tone: "text-foreground/40" },
};
const STATUSES = Object.keys(STATUS) as IssueStatus[];

const CELL =
  "relative -mx-1.5 flex min-w-0 items-center gap-2 rounded-keycap px-1.5 py-1 font-sans text-body text-foreground/80 outline-none transition-colors duration-150 ease-out-soft hover:bg-foreground/[0.04] hover:text-foreground data-[state=open]:bg-foreground/[0.04]";
const GRID = "grid grid-cols-[64px_minmax(0,1fr)_128px_140px] items-center gap-3 px-5";

function AssigneeMenu({ people, value, onChange, label }: { people: People; value: string | null; onChange: (id: string | null) => void; label: string }) {
  const name = value ? people.nameOf("agent", value) : "No assignee";
  return (
    <Menu>
      <MenuTrigger asChild>
        <button type="button" aria-label={label} className={CELL}>
          {value ? <ActorAvatar kind="agent" id={value} name={name} size={16} /> : <Icon name="user" size={15} className="text-foreground/40" />}
          <span className={cn("truncate", !value && "text-muted-foreground")}>{name}</span>
        </button>
      </MenuTrigger>
      <MenuContent align="start" className="w-56">
        <MenuLabel>Assign to</MenuLabel>
        <MenuItem onSelect={() => onChange(null)}>
          <Icon name="user" />
          <span className="flex-1">No assignee</span>
          {!value && <Icon name="check" className="ml-auto" />}
        </MenuItem>
        <MenuSeparator />
        {people.crew.map((a) => (
          <MenuItem key={a.id} onSelect={() => onChange(a.id)}>
            <ActorAvatar kind="agent" id={a.id} name={a.name} size={16} />
            <span className="min-w-0 flex-1 truncate">{a.name}</span>
            {value === a.id && <Icon name="check" className="ml-auto" />}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

function IssueRow({ issue, people, onUpdate }: { issue: Issue; people: People; onUpdate: (patch: { status?: IssueStatus; assigneeId?: string | null }) => void }) {
  const status = STATUS[issue.status];
  return (
    <li data-issue-key={issue.key} className={cn(GRID, "group/row relative min-h-12 border-t border-(--hairline) py-2 transition-colors duration-150 hover:bg-foreground/[0.02]")}>
      <span className="truncate font-mono text-note text-muted-foreground">{issue.key}</span>
      <span className={cn("truncate font-sans text-body text-foreground/85", issue.status === "canceled" && "text-muted-foreground line-through")}>{issue.title}</span>
      <Menu>
        <MenuTrigger asChild>
          <button type="button" aria-label={`Status of ${issue.key}: ${status.label}`} data-status={issue.status} className={CELL}>
            <Icon name={status.icon} size={15} weight="bold" className={status.tone} />
            <span className="truncate">{status.label}</span>
          </button>
        </MenuTrigger>
        <MenuContent align="start" className="w-48">
          <MenuLabel>Status</MenuLabel>
          {STATUSES.map((s) => (
            <MenuItem key={s} onSelect={() => onUpdate({ status: s })}>
              <Icon name={STATUS[s].icon} weight="bold" className={STATUS[s].tone} />
              <span className="flex-1">{STATUS[s].label}</span>
              {issue.status === s && <Icon name="check" className="ml-auto" />}
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
      <AssigneeMenu people={people} value={issue.assigneeId} label={`Assignee of ${issue.key}`} onChange={(assigneeId) => onUpdate({ assigneeId })} />
    </li>
  );
}

export function IssuesPage() {
  const workspaceId = useApp((s) => s.activeWorkspaceId);
  const people = usePeople();
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [title, setTitle] = useState("");
  const [assigneeId, setAssigneeId] = useState<string | null>(null);
  const [error, setError] = useState("");

  usePoll(async () => {
    if (!workspaceId) return;
    setIssues((await api.listIssues(workspaceId)).issues);
  }, 10_000);

  async function run(fn: () => Promise<unknown>) {
    setError("");
    try {
      await fn();
      if (workspaceId) setIssues((await api.listIssues(workspaceId)).issues);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The change could not be saved.");
    }
  }

  function create(e: FormEvent) {
    e.preventDefault();
    const t = title.trim();
    if (!t || !workspaceId) return;
    void run(async () => {
      await api.createIssue(workspaceId, { title: t, assigneeId });
      setTitle("");
    });
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-6 px-4 py-7 @min-[40rem]:px-8">
        <header className="flex min-w-0 select-none items-center gap-3">
          <span className="k-plate-soft flex size-9 shrink-0 items-center justify-center rounded-keycap text-foreground/75 [&_svg]:size-[17px]">
            <Icon name="circle-dot" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="font-sans text-lead font-semibold tracking-tight text-foreground">Issues</h1>
              {issues && <span className="rounded-full bg-foreground/[0.06] px-2 py-px text-micro leading-[18px] k-num text-muted-foreground">{issues.length}</span>}
            </div>
            <p className="mt-0.5 truncate font-sans text-note leading-[18px] text-muted-foreground">Work you and your agents have written down. Agents read and update these too.</p>
          </div>
        </header>
        <form onSubmit={create} className="k-hairline flex items-center gap-2 rounded-overlay py-2 pl-4 pr-2">
          <Icon name="plus" size={15} className="shrink-0 text-muted-foreground" />
          <input
            aria-label="New issue title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Write down an issue…"
            className="h-9 min-w-0 flex-1 bg-transparent font-sans text-body text-foreground outline-none placeholder:text-foreground/40"
          />
          <div className="w-[150px] shrink-0">
            <AssigneeMenu people={people} value={assigneeId} label="Assignee for the new issue" onChange={setAssigneeId} />
          </div>
          <Button type="submit" size="sm" variant="soft" disabled={!title.trim()}>
            Create issue
          </Button>
        </form>
        {error && (
          <p role="alert" className="break-words font-sans text-body text-fault-ink">
            {error}
          </p>
        )}
        <div className="k-hairline overflow-hidden rounded-overlay">
          <div className={cn(GRID, "h-9 font-sans text-note font-medium text-muted-foreground")}>
            <span>Key</span>
            <span>Title</span>
            <span>Status</span>
            <span>Assignee</span>
          </div>
          {issues === null ? (
            <p className="border-t border-(--hairline) px-5 py-6 text-body text-muted-foreground">Loading issues…</p>
          ) : issues.length === 0 ? (
            <p className="border-t border-(--hairline) px-5 py-6 text-body text-muted-foreground">No issues yet. Write one down above and assign it to an agent.</p>
          ) : (
            <ul>
              {issues.map((issue) => (
                <IssueRow key={issue.id} issue={issue} people={people} onUpdate={(patch) => void run(() => api.updateIssue(issue.id, patch))} />
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
