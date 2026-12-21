import { Dialog as RDialog } from "radix-ui";
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import type { TriggerFiles, TriggerLogEntry, TriggersPage, TriggerView } from "../../../shared/triggers.js";
import { api } from "../../lib/api.js";
import { cn, relativeTime } from "../../lib/utils.js";
import { Button, Dot } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { Dialog, DialogContent, IconButton, Menu, MenuContent, MenuItem, MenuTrigger, modKey, Segmented, Switch } from "../ui/primitives.js";

// The Heartbeat tab of an agent's profile: each trigger with what the runner did with it, its two files in an editor, a sheet that creates
// one, and the runner's recent decisions. Writes go through the bridge's trigger routes.

type FileKey = keyof TriggerFiles;
const FILE_NAME: Record<FileKey, string> = { meta: "TRIGGER.md", check: "check.js" };

const SCHEDULES = [
  { value: "5m", label: "Every 5 minutes" },
  { value: "15m", label: "Every 15 minutes" },
  { value: "1h", label: "Every hour" },
  { value: "1d", label: "Every day" },
  { value: "messages", label: "Only on new messages" },
] as const;
type Schedule = (typeof SCHEDULES)[number]["value"];

/** How each kind of line in log.jsonl reads. */
const DECISIONS: Record<TriggerLogEntry["result"], { label: string; tone: "active" | "pending" | "failed" }> = {
  wake: { label: "Woke", tone: "active" },
  "wake-declined": { label: "Declined", tone: "pending" },
  "over-budget": { label: "Over budget", tone: "pending" },
  error: { label: "Error", tone: "failed" },
  invalid: { label: "Refused", tone: "failed" },
};

const STARTER_CHECK = `// Runs on its own, with no model call. Return null to let the agent sleep,
// or { wake: true, reason } to wake it in the thread that needs it.
export async function check(event, ctx) {
  const [oldest] = await ctx.unanswered(30);
  if (!oldest) return null;
  return {
    wake: true,
    reason: "A message has waited 30 minutes for an answer",
    surface: oldest.surface,
    subject_id: oldest.subject_id,
    message_id: oldest.id,
    key: oldest.id,
  };
}
`;

const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);

const ago = (iso: string) => (relativeTime(iso) === "now" ? "just now" : `${relativeTime(iso)} ago`);

function everyLabel(ms: number): string {
  const [size, unit] = ([[86_400_000, "d"], [3_600_000, "h"], [60_000, "m"]] as const).find(([n]) => ms % n === 0) ?? [1000, "s"];
  return `Every ${ms / size}${unit}`;
}

/** The one-line summary under a trigger's name. */
export function summaryOf(t: TriggerView): string {
  const s = t.settings;
  return [
    s && !s.enabled && "Off",
    !t.hasCheck && "Waiting for check.js",
    s?.everyMs && everyLabel(s.everyMs),
    s?.on.includes("message") && "on new messages",
    s?.description,
  ]
    .filter(Boolean)
    .join(" · ");
}

function decisionDetail(l: TriggerLogEntry): string {
  if (l.result === "wake") return l.event === "tick" ? "on its schedule" : l.event.startsWith("message:") ? "on a new message" : "";
  return (l.error ?? l.detail ?? "").split("\n")[0];
}

/** The TRIGGER.md the New heartbeat sheet writes. */
function triggerMeta(form: { description: string; every: Schedule; onMessages: boolean }): string {
  const description = form.description.replace(/\s+/g, " ").trim();
  const ticks = form.every !== "messages";
  return [
    "---",
    ...(form.onMessages || !ticks ? ["on: [message]"] : []),
    ...(ticks ? [`every: ${form.every}`] : []),
    "max_wakes_per_hour: 6",
    "enabled: true",
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
    description,
    "",
  ].join("\n");
}

const ALERT = "rounded-plate border border-fault/25 bg-fault/[0.06] px-3 py-2 text-note text-fault-ink";
const INPUT =
  "k-recess-soft flex h-9 w-full min-w-0 rounded-keycap px-3 py-1.5 text-body text-foreground transition-[border-color,box-shadow] duration-150 ease-out-soft placeholder:text-muted-foreground/70 hover:border-border-strong focus-visible:border-border-strong focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/30";
const CODE =
  "field-sizing-content w-full resize-none rounded-keycap border border-border bg-surface-1 px-3 py-2.5 text-foreground shadow-recess outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-4 focus-visible:ring-ring/20";

function TriggerStatus({ t }: { t: TriggerView }) {
  const items: ReactNode[] = [];
  if (t.refused) {
    items.push(
      <span key="refused" className="flex min-w-0 items-center gap-1.5 text-fault-ink/85">
        <Dot tone="failed" />
        Not running: {t.refused}
      </span>,
    );
  } else if (t.settings) {
    if (t.runner?.paused) {
      items.push(
        <span key="paused" className="flex items-center gap-1.5 text-frontier-ink">
          <Dot tone="pending" />
          Paused after 5 errors in a row. Edit either file to run it again.
        </span>,
      );
    }
    items.push(
      <span key="budget" data-trigger-budget className="tabular-nums">
        {t.runner?.wakesThisHour ?? 0} of {t.settings.maxWakesPerHour} wakes this hour
      </span>,
    );
  }
  if (t.last && !(t.refused && t.last.result === "invalid")) {
    const d = DECISIONS[t.last.result];
    const detail = decisionDetail(t.last);
    items.push(
      <span key="last" data-trigger-last={t.last.result} className="flex min-w-0 items-center gap-1.5">
        <Dot tone={d.tone} />
        <span className="shrink-0">
          {d.label} {ago(t.last.at)}
        </span>
        {detail && <span className="min-w-0 truncate text-foreground/40">· {detail}</span>}
      </span>,
    );
  }
  if (!items.length) return null;
  return <div className="-mt-1 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 pb-2.5 pl-11 pr-4 text-note text-foreground/50">{items}</div>;
}

function TriggerRows({ t, onOpen, onSwitch }: { t: TriggerView; onOpen: (file: FileKey) => void; onSwitch: (enabled: boolean) => void }) {
  const summary = summaryOf(t);
  return (
    <>
      <li data-trigger-row={t.name} data-trigger-state={t.refused ? "refused" : t.settings?.enabled ? "on" : "off"} className="transition-colors duration-150 ease-out-soft hover:bg-foreground/[0.02]">
        <div className="flex min-h-11 items-center gap-3 pr-4">
          <button type="button" onClick={() => onOpen("meta")} className="group/row flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2.5 pl-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30">
            <Icon name="heart-pulse" className="size-4 shrink-0 text-muted-foreground transition-colors group-hover/row:text-foreground/80" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body font-medium text-foreground">{t.name}</span>
              {summary && <span className="mt-0.5 block truncate text-body text-muted-foreground">{summary}</span>}
            </span>
            {t.modifiedAt && <span className="shrink-0 text-micro k-num text-foreground/40">{relativeTime(t.modifiedAt)}</span>}
          </button>
          {t.settings && <Switch checked={t.settings.enabled} onCheckedChange={onSwitch} aria-label={`${t.name} runs`} />}
        </div>
        <TriggerStatus t={t} />
      </li>
      {t.hasCheck && (
        <li>
          <button
            type="button"
            onClick={() => onOpen("check")}
            className="group/row flex min-h-11 w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left outline-none transition-colors duration-150 ease-out-soft hover:bg-foreground/[0.02] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
          >
            <Icon name="file-code" className="size-4 shrink-0 text-muted-foreground transition-colors group-hover/row:text-foreground/80" />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-mono text-note font-medium text-foreground">{t.name}/check.js</span>
              <span className="mt-0.5 block truncate text-body text-muted-foreground">What it checks before waking the agent.</span>
            </span>
          </button>
        </li>
      )}
    </>
  );
}

function RecentDecisions({ log }: { log: TriggerLogEntry[] }) {
  if (!log.length) return null;
  return (
    <section aria-label="Recent decisions" className="flex min-w-0 flex-col gap-2 pt-3">
      <div className="flex items-baseline justify-between gap-3 px-1">
        <h3 className="text-body font-medium text-foreground">Recent decisions</h3>
        <span className="text-note text-foreground/40">A check that let the agent sleep isn't logged.</span>
      </div>
      <ul className="k-wash divide-y divide-border/60 overflow-hidden rounded-plate">
        {log.slice(0, 12).map((l, i) => {
          const d = DECISIONS[l.result];
          const detail = decisionDetail(l);
          return (
            <li key={`${l.at}-${i}`} data-decision={l.result} className="flex min-h-10 min-w-0 items-center gap-3 px-4 py-2 text-body">
              <Dot tone={d.tone} />
              <span className="shrink-0 font-medium text-foreground/85">{d.label}</span>
              <span className="shrink-0 font-mono text-note text-foreground/50">{l.trigger}</span>
              <span className="min-w-0 flex-1 truncate text-note text-muted-foreground" title={detail}>
                {detail}
              </span>
              <span className="shrink-0 text-micro k-num text-foreground/40">{ago(l.at)}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function TriggerEditor({
  workspaceId,
  agentId,
  agentName,
  name,
  initialFile,
  onBack,
  onChanged,
}: {
  workspaceId: string;
  agentId: string;
  agentName: string;
  name: string;
  initialFile: FileKey;
  onBack: () => void;
  onChanged: () => void;
}) {
  const [file, setFile] = useState<FileKey>(initialFile);
  const [saved, setSaved] = useState<TriggerFiles | null>(null);
  const [draft, setDraft] = useState<Record<FileKey, string>>({ meta: "", check: "" });
  const [busy, setBusy] = useState<"saving" | "deleting" | null>(null);
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    let live = true;
    api.readTrigger(workspaceId, agentId, name).then(
      ({ files }) => {
        if (!live) return;
        setSaved(files);
        setDraft({ meta: files.meta ?? triggerMeta({ description: name, every: "15m", onMessages: false }), check: files.check ?? STARTER_CHECK });
      },
      (err: Error) => live && setError(err.message),
    );
    return () => {
      live = false;
    };
  }, [workspaceId, agentId, name]);

  const dirty = (k: FileKey) => saved !== null && draft[k] !== saved[k];
  const changed = (["meta", "check"] as const).filter(dirty);

  async function save() {
    if (!changed.length || busy) return;
    setBusy("saving");
    setError("");
    try {
      const files = Object.fromEntries(changed.map((k) => [k, draft[k]]));
      await api.saveTrigger(workspaceId, agentId, name, files);
      setSaved((s) => s && { ...s, ...files });
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("deleting");
    try {
      await api.deleteTrigger(workspaceId, agentId, name);
      onChanged();
      onBack();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
      setConfirming(false);
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void save();
    }
  };

  return (
    <section data-heartbeat-editor={name} aria-label={`${name} heartbeat files`} className="flex min-w-0 flex-col gap-3">
      <div className="flex min-h-8 flex-wrap items-center gap-2">
        <IconButton aria-label="Back to the heartbeat list" onClick={onBack}>
          <Icon name="arrow-left" className="size-4" />
        </IconButton>
        <nav aria-label="Path" className="flex min-w-0 items-center gap-1.5 text-body text-muted-foreground">
          <button type="button" onClick={onBack} className="shrink-0 outline-none transition-colors hover:text-foreground">
            Heartbeat
          </button>
          <Icon name="chevron-right" className="size-3.5 shrink-0 text-foreground/30" />
          <span className="truncate font-medium text-foreground">{name}</span>
        </nav>
        <span className="ml-auto flex items-center gap-2">
          <Segmented
            aria-label="File"
            value={file}
            onChange={setFile}
            options={(["meta", "check"] as const).map((k) => ({ value: k, label: FILE_NAME[k], hint: dirty(k) ? "•" : undefined }))}
          />
          <IconButton aria-label="Delete heartbeat" title="Delete heartbeat" disabled={busy !== null} onClick={() => setConfirming(true)}>
            <Icon name="trash-2" className="size-4" />
          </IconButton>
          <Button size="sm" disabled={!changed.length || busy !== null} onClick={() => void save()}>
            {busy === "saving" ? "Saving…" : "Save"}
          </Button>
        </span>
      </div>
      {error && (
        <div role="alert" className={ALERT}>
          {error}
        </div>
      )}
      {saved === null ? (
        !error && <div className="k-wash min-h-[480px] animate-pulse rounded-overlay" />
      ) : (
        <textarea
          key={file}
          value={draft[file]}
          onChange={(e) => setDraft((d) => ({ ...d, [file]: e.target.value }))}
          onKeyDown={onKeyDown}
          spellCheck={false}
          aria-label={`Source for ${name}/${FILE_NAME[file]}`}
          className="k-wash min-h-[480px] w-full resize-y rounded-overlay px-6 py-5 font-mono text-body leading-6 text-foreground/85 outline-none transition-[border-color,box-shadow] duration-150 ease-out-soft focus-visible:border-border-strong"
        />
      )}
      <p className="px-1 text-note text-foreground/40">
        {modKey("S")} saves. TRIGGER.md has to read as a valid heartbeat before it's written, and the runner picks a change up within 10 seconds.
      </p>
      <Dialog open={confirming} onOpenChange={(o) => busy === null && setConfirming(o)}>
        <DialogContent
          title={`Delete the ${name} heartbeat?`}
          description={`This removes its folder, with TRIGGER.md and check.js. ${agentName} stops waking from it at the runner's next scan.`}
          className="sm:max-w-[420px]"
        >
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={busy !== null} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button variant="destructive" disabled={busy !== null} onClick={() => void remove()}>
              {busy === "deleting" ? "Deleting…" : "Delete"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}

interface NewForm {
  name: string;
  description: string;
  every: Schedule;
  onMessages: boolean;
  code: string;
}
const NEW_FORM: NewForm = { name: "", description: "", every: "15m", onMessages: false, code: STARTER_CHECK };

function NewHeartbeatSheet({
  open,
  agentName,
  taken,
  onCreate,
  onClose,
}: {
  open: boolean;
  agentName: string;
  taken: string[];
  onCreate: (input: { name: string; meta: string; check: string }) => Promise<void>;
  onClose: () => void;
}) {
  const [form, setForm] = useState<NewForm>(NEW_FORM);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    setForm(NEW_FORM);
    setError("");
    setBusy(false);
  }, [open]);

  const id = slug(form.name);
  const isTaken = Boolean(id) && taken.includes(id);
  const ready = Boolean(id) && !isTaken && Boolean(form.description.trim()) && Boolean(form.code.trim());
  const set = (patch: Partial<NewForm>) => setForm((f) => ({ ...f, ...patch }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      await onCreate({ name: id, meta: triggerMeta(form), check: `${form.code.trim()}\n` });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <RDialog.Root open={open} onOpenChange={(o) => !o && !busy && onClose()}>
      <RDialog.Portal>
        <RDialog.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
        <RDialog.Content
          onOpenAutoFocus={(e) => e.preventDefault()}
          data-new-heartbeat
          className="fixed inset-y-0 right-0 z-50 flex h-full w-full flex-col overflow-hidden bg-surface-1 text-foreground shadow-elev-3 outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right sm:m-2 sm:h-[calc(100%-16px)] sm:max-w-[520px] sm:rounded-overlay sm:border sm:border-border"
        >
          <form onSubmit={(e) => void submit(e)} className="flex min-h-0 flex-1 flex-col">
            <div className="px-6 pb-5 pr-14 pt-6">
              <div className="flex items-start gap-3.5">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-plate border border-border/70 bg-foreground/[0.03] text-foreground/75">
                  <Icon name="heart-pulse" className="size-[18px]" />
                </span>
                <div className="min-w-0">
                  <RDialog.Title className="k-heading-lg leading-tight text-foreground">New heartbeat</RDialog.Title>
                  <RDialog.Description className="mt-1 text-body leading-relaxed text-muted-foreground">
                    Code that wakes {agentName} when it is needed, without a model call. It starts within 10 seconds.
                  </RDialog.Description>
                </div>
              </div>
            </div>
            <fieldset disabled={busy} className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-5 disabled:opacity-60">
              <div className="space-y-2">
                <label htmlFor="heartbeat-name" className="text-body font-medium text-foreground">
                  Name
                </label>
                <input id="heartbeat-name" value={form.name} placeholder="Unanswered messages" autoComplete="off" aria-invalid={isTaken} onChange={(e) => set({ name: e.target.value })} className={INPUT} />
                <p className={cn("flex min-w-0 items-center gap-1.5 text-micro", isTaken ? "text-fault-ink" : "text-foreground/45")}>
                  {isTaken ? (
                    "There's already a heartbeat with this name."
                  ) : (
                    <>
                      <Icon name="file-code" className="size-3.5 shrink-0" />
                      <span className="truncate font-mono">triggers/{id || "name"}/check.js</span>
                    </>
                  )}
                </p>
              </div>
              <div className="space-y-2">
                <label htmlFor="heartbeat-what" className="text-body font-medium text-foreground">
                  What it looks for
                </label>
                <input id="heartbeat-what" value={form.description} placeholder="Questions nobody has answered" autoComplete="off" onChange={(e) => set({ description: e.target.value })} className={INPUT} />
              </div>
              <div className="space-y-2">
                <span id="heartbeat-every" className="text-body font-medium text-foreground">
                  How often
                </span>
                <Menu>
                  <MenuTrigger asChild>
                    <button type="button" aria-labelledby="heartbeat-every" className={cn(INPUT, "items-center justify-between text-left")}>
                      {SCHEDULES.find((s) => s.value === form.every)?.label}
                      <Icon name="chevron-down" className="size-4 text-muted-foreground" />
                    </button>
                  </MenuTrigger>
                  <MenuContent align="start" className="w-[var(--radix-dropdown-menu-trigger-width)]">
                    {SCHEDULES.map((s) => (
                      <MenuItem key={s.value} onSelect={() => set({ every: s.value })}>
                        {s.label}
                        {s.value === form.every && <Icon name="check" className="ml-auto size-4" />}
                      </MenuItem>
                    ))}
                  </MenuContent>
                </Menu>
                {form.every !== "messages" && (
                  <label className="flex items-center justify-between gap-3 pt-2 text-body text-foreground">
                    Also on each new message
                    <Switch checked={form.onMessages} onCheckedChange={(onMessages) => set({ onMessages })} aria-label="Also on each new message" />
                  </label>
                )}
              </div>
              <div className="space-y-2">
                <label htmlFor="heartbeat-code" className="text-body font-medium text-foreground">
                  Code
                </label>
                <textarea id="heartbeat-code" rows={12} value={form.code} spellCheck={false} onChange={(e) => set({ code: e.target.value })} className={cn(CODE, "min-h-[14rem] font-mono text-note leading-5")} />
              </div>
            </fieldset>
            {error && (
              <p role="alert" className="px-6 pb-3 text-note text-fault-ink">
                {error}
              </p>
            )}
            <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
              <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={!ready || busy}>
                {busy ? "Creating…" : "Create heartbeat"}
              </Button>
            </div>
          </form>
          <RDialog.Close className="absolute right-3 top-3 inline-flex size-11 cursor-pointer items-center justify-center rounded-keycap text-muted-foreground transition-[background-color,color,transform] duration-150 ease-out-soft hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.97] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/30">
            <Icon name="x" className="h-4 w-4" />
            <span className="sr-only">Close</span>
          </RDialog.Close>
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}

type Panel = { kind: "list" } | { kind: "edit"; name: string; file: FileKey };

export function HeartbeatTab({
  workspaceId,
  agentId,
  agentName,
  page,
  reload,
}: {
  workspaceId: string;
  agentId: string;
  agentName: string;
  page: TriggersPage | null;
  reload: () => Promise<void>;
}) {
  const [panel, setPanel] = useState<Panel>({ kind: "list" });
  const [creating, setCreating] = useState(false);

  async function create(input: { name: string; meta: string; check: string }) {
    await api.createTrigger(workspaceId, { agentId, ...input });
    setCreating(false);
    await reload();
  }

  async function switchTo(t: TriggerView, enabled: boolean) {
    try {
      await api.switchTrigger(workspaceId, agentId, t.name, enabled);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
    await reload();
  }

  if (panel.kind === "edit") {
    return (
      <TriggerEditor
        key={panel.name}
        workspaceId={workspaceId}
        agentId={agentId}
        agentName={agentName}
        name={panel.name}
        initialFile={panel.file}
        onBack={() => setPanel({ kind: "list" })}
        onChanged={() => void reload()}
      />
    );
  }

  const triggers = page?.triggers ?? [];
  return (
    <section aria-label="Heartbeat" className="flex min-w-0 flex-col gap-3">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <p className="min-w-0 text-body leading-5 text-muted-foreground">Checks that wake this agent on a schedule or when something happens, without a model call.</p>
        <Button variant="outline" size="sm" className="shrink-0" onClick={() => setCreating(true)}>
          <Icon name="plus" />
          New heartbeat
        </Button>
      </div>
      {page && !page.runnerOn && (
        <p className="rounded-plate border border-frontier/25 bg-frontier/[0.06] px-3 py-2 text-note text-frontier-ink">
          Triggers are off in this Kestrel (KESTREL_TRIGGERS=0). The files are kept, but nothing runs them.
        </p>
      )}
      {!page ? (
        <div className="k-wash h-24 animate-pulse rounded-plate" />
      ) : triggers.length === 0 ? (
        <div className="k-wash rounded-plate">
          <div className="flex animate-fade-in flex-col items-center gap-3 px-6 py-12 text-center">
            <span className="k-plate-soft flex size-11 items-center justify-center rounded-plate text-foreground/75">
              <Icon name="heart-pulse" className="size-[18px]" />
            </span>
            <p className="k-heading text-foreground">No heartbeat yet</p>
            <div className="max-w-[56ch] text-body leading-6 text-muted-foreground">Checks you add, or {agentName} sets up to wake itself, show up here.</div>
          </div>
        </div>
      ) : (
        <ul className="k-wash divide-y divide-border/60 overflow-hidden rounded-plate">
          {triggers.map((t) => (
            <TriggerRows key={t.name} t={t} onOpen={(file) => setPanel({ kind: "edit", name: t.name, file })} onSwitch={(enabled) => void switchTo(t, enabled)} />
          ))}
        </ul>
      )}
      <RecentDecisions log={page?.log ?? []} />
      <NewHeartbeatSheet open={creating} agentName={agentName} taken={triggers.map((t) => t.name)} onCreate={create} onClose={() => setCreating(false)} />
    </section>
  );
}
