import { Popover } from "radix-ui";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { MODEL_TIER_CONFIG } from "../../../shared/agents.js";
import type { ChatEngineId, EffortLevel, ModelsView, ModelTier, PermissionMode } from "../../../shared/types.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { useModels } from "../../store/models.js";
import { ClaudeMark } from "../ui/claude-mark.js";
import { Icon } from "../ui/icon.js";

// The row under the composer. Left: one
// model picker that also chooses the engine, and where the chat runs. Right: the mode (act or plan) and, for Claude Code,
// its autonomy. Exploration and Autonomy pickers would change nothing here, so Kestrel keeps only controls
// that change the run.

const TIERS: ModelTier[] = ["frontier", "balanced", "economy"];

export const EFFORTS: Array<{ id: EffortLevel; label: string }> = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
];

type Tone = "amber" | "emerald" | "blue" | "zinc";
const TONES: Record<Tone, { tile: string; icon: string; text: string }> = {
  amber: { tile: "border-frontier/30 bg-frontier/10 dark:border-frontier/25", icon: "text-frontier-ink", text: "text-frontier-ink" },
  emerald: { tile: "border-verifier/30 bg-verifier/10 dark:border-verifier/25", icon: "text-verifier-ink", text: "text-verifier-ink" },
  blue: { tile: "border-blue-500/30 bg-blue-500/10 dark:border-blue-500/25", icon: "text-blue-600 dark:text-blue-400", text: "text-blue-700 dark:text-blue-300" },
  zinc: { tile: "border-zinc-500/30 bg-zinc-500/10 dark:border-zinc-400/25", icon: "text-zinc-500 dark:text-zinc-400", text: "text-zinc-600 dark:text-zinc-300" },
};

const TRIGGER =
  "inline-flex h-8 min-w-0 cursor-pointer items-center gap-1.5 rounded-keycap px-2 text-body font-medium text-foreground/80 outline-none transition-[background-color,color] duration-150 ease-out-soft hover:bg-foreground/[0.05] hover:text-foreground focus-visible:bg-foreground/[0.05] data-[state=open]:bg-foreground/[0.05] data-[state=open]:text-foreground disabled:pointer-events-none disabled:opacity-50";
const OPTION_ROW = "flex w-full cursor-pointer items-center gap-2.5 rounded-keycap px-2.5 py-2 text-left outline-none transition-colors duration-150 disabled:cursor-default";
const TITLE = "px-2.5 pb-1.5 pt-1 text-note font-medium text-muted-foreground";

function PickerShell({ trigger, align, children, width = "w-[284px]", onOpenChange }: { trigger: ReactNode; align: "start" | "end"; children: (close: () => void) => ReactNode; width?: string; onOpenChange?: (open: boolean) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        onOpenChange?.(next);
      }}
    >
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align={align}
          sideOffset={8}
          collisionPadding={12}
          className={cn("k-overlay z-50 max-h-(--radix-popover-content-available-height) overflow-y-auto rounded-overlay p-1.5 animate-rise-in outline-none", width)}
        >
          {children(() => setOpen(false))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** One row of the model picker: an engine and a tier, with what the hover card shows. */
interface ModelOption {
  engine: ChatEngineId;
  tier: ModelTier;
  /** The trigger's words while this is the chat's model. */
  trigger: string;
  title: string;
  sub: string;
  /** The reasoning levels the model takes; null when it answers without a thinking step. */
  efforts: EffortLevel[] | null;
  spec: Array<[string, string]>;
  /** Why it cannot be used right now, shown in amber. */
  warning?: string;
}

interface ModelGroup {
  engine: ChatEngineId;
  label: string;
  sub: string;
  options: ModelOption[];
  /** Set when this chat cannot move to the group's engine: the rows give way to this line. */
  locked?: string;
}

const compact = (n: number | null) => (n ? (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`) : "—");

function kestrelOptions(view: ModelsView | null): ModelOption[] {
  return TIERS.map((tier) => {
    const tierName = MODEL_TIER_CONFIG[tier].label;
    const t = view?.tiers.find((x) => x.tier === tier);
    if (!t) return { engine: "pi", tier, trigger: tierName, title: tierName, sub: "Loading models…", efforts: null, spec: [] };
    const efforts = EFFORTS.map((e) => e.id).filter((id) => t.thinkingLevels.includes(id));
    return {
      engine: "pi",
      tier,
      trigger: `${tierName} · ${t.name}`,
      title: t.name,
      sub: `${tierName} · ${t.provider}${t.images ? " · sees images" : ""}`,
      efforts: efforts.length ? efforts : null,
      spec: [
        ["Served by", t.provider],
        ["Context", compact(t.contextWindow)],
        ["Max output", compact(t.maxTokens)],
      ],
      ...(t.answers ? {} : { warning: "Not answering" }),
    };
  });
}

function claudeOptions(contextWindow: number | null, signedIn: boolean): ModelOption[] {
  return TIERS.map((tier) => {
    const name = MODEL_TIER_CONFIG[tier].shortModel;
    return {
      engine: "claude-code",
      tier,
      trigger: `Claude Code · ${name}`,
      title: name,
      sub: `${MODEL_TIER_CONFIG[tier].label} · your Claude plan`,
      efforts: EFFORTS.map((e) => e.id),
      spec: [
        ["Served by", "Your Claude plan"],
        ["Context", compact(contextWindow)],
        ["Runs via", "claude CLI"],
      ],
      ...(signedIn ? {} : { warning: "Signed out" }),
    };
  });
}

const ENGINE_NAME: Record<ChatEngineId, string> = { pi: "Kestrel", "claude-code": "Claude Code" };

function modelGroups(engine: ChatEngineId, canSwitch: boolean, view: ModelsView | null, contextWindow: number | null, signedIn: boolean): ModelGroup[] {
  const locked = (other: ChatEngineId) => (canSwitch || other === engine ? undefined : `This chat runs on ${ENGINE_NAME[engine]}. Start a new chat to use ${ENGINE_NAME[other]}.`);
  return [
    { engine: "pi", label: "Kestrel", sub: "Your tiers, with the crew", options: kestrelOptions(view), locked: locked("pi") },
    {
      engine: "claude-code",
      label: "Claude Code",
      sub: signedIn ? "Your Claude subscription" : "Not signed in: see Settings → Providers",
      options: claudeOptions(contextWindow, signedIn),
      locked: locked("claude-code"),
    },
  ];
}

/** The level a run really gets: pi moves an unsupported level to the nearest one above, else the highest below. */
function effectiveEffort(efforts: EffortLevel[], effort: EffortLevel): EffortLevel {
  if (efforts.includes(effort)) return effort;
  const rank = (e: EffortLevel) => EFFORTS.findIndex((x) => x.id === e);
  return efforts.find((e) => rank(e) > rank(effort)) ?? efforts[efforts.length - 1];
}

const markOf = (engine: ChatEngineId, size = 15) =>
  engine === "pi" ? <Icon name="cpu" size={size} className="shrink-0 text-foreground/70" /> : <ClaudeMark size={size} className="shrink-0 rounded-chip" />;

export interface ModelChoice {
  engine: ChatEngineId;
  modelTier: ModelTier;
  effort?: EffortLevel;
}

export function ModelPicker({
  engine,
  canSwitchEngine,
  tier,
  effort,
  contextWindow,
  onChoose,
}: {
  engine: ChatEngineId;
  /** Only an empty chat that is not running may change engine (the bridge refuses otherwise). */
  canSwitchEngine: boolean;
  tier: ModelTier;
  effort: EffortLevel;
  contextWindow: number | null;
  onChoose: (choice: ModelChoice) => void;
}) {
  const view = useModels((s) => s.view);
  const load = useModels((s) => s.load);
  const auth = useApp((s) => s.auth);
  useEffect(() => {
    if (!view && (engine === "pi" || canSwitchEngine)) void load();
  }, [view, load, engine, canSwitchEngine]);
  const groups = modelGroups(engine, canSwitchEngine, view, contextWindow, auth?.loggedIn !== false);
  const options = groups.flatMap((g) => (g.locked ? [] : g.options));
  const current = options.find((o) => o.engine === engine && o.tier === tier) ?? options.find((o) => o.engine === engine)!;
  const keyOf = (o: ModelOption) => `${o.engine}:${o.tier}`;
  const [hover, setHover] = useState<string | null>(null);
  const leave = useRef<number | undefined>(undefined);
  const hovered = options.find((o) => keyOf(o) === hover);
  const shownEffort = current.efforts ? effectiveEffort(current.efforts, effort) : null;
  const isCurrent = (o: ModelOption) => o.engine === engine && o.tier === tier;

  return (
    <PickerShell
      align="start"
      width="w-[300px] overflow-visible"
      onOpenChange={(open) => open && (engine === "pi" || canSwitchEngine) && void load()}
      trigger={
        <button type="button" className={cn(TRIGGER, "text-foreground/85")} aria-label="Pick the model" data-model-trigger data-engine-trigger={engine}>
          <span className="relative inline-flex shrink-0">
            {markOf(engine)}
            {current.warning && <span className="absolute -right-0.5 -top-0.5 size-1.75 rounded-full bg-frontier ring-2 ring-background" />}
          </span>
          <span className="hidden truncate @[328px]/modes:inline">{current.trigger}</span>
          {shownEffort && <span className="hidden truncate text-muted-foreground @[408px]/modes:inline">{EFFORTS.find((e) => e.id === shownEffort)?.label}</span>}
          <Icon name="chevron-down" weight="bold" className="size-3 shrink-0 opacity-50" />
        </button>
      }
    >
      {(close) => (
        <div className="relative" onMouseLeave={() => (leave.current = window.setTimeout(() => setHover(null), 150))}>
          <div className="flex items-center justify-between gap-2 px-2.5 pb-1 pt-1">
            <span className="text-note font-medium text-muted-foreground">Pick the model</span>
            <button
              type="button"
              aria-label="Edit tiers"
              title="Edit tiers"
              onClick={() => {
                close();
                useApp.getState().setView({ kind: "settings", section: "models" });
              }}
              className="-my-1 inline-flex size-6 items-center justify-center rounded-keycap text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.05] hover:text-foreground"
            >
              <Icon name="settings" size={14} />
            </button>
          </div>
          <div role="listbox" aria-label="Model">
            {groups.map((g) => (
              <div key={g.engine} role="group" aria-label={g.label} data-engine-group={g.engine} className="border-t border-border/60 pt-1 first:border-t-0 first:pt-0">
                <div className="flex items-center gap-2 px-2.5 pb-1 pt-1.5" onMouseEnter={() => setHover(null)}>
                  {markOf(g.engine, 13)}
                  <span className="shrink-0 whitespace-nowrap text-note font-medium text-foreground/80">{g.label}</span>
                  <span className="min-w-0 truncate text-micro text-muted-foreground">{g.locked ? "" : g.sub}</span>
                </div>
                {g.locked ? (
                  <p className="px-2.5 pb-2 text-note leading-[1.4] text-muted-foreground" data-engine-locked={g.engine}>
                    {g.locked}
                  </p>
                ) : (
                  g.options.map((o) => (
                    <button
                      key={keyOf(o)}
                      type="button"
                      role="option"
                      aria-selected={isCurrent(o)}
                      data-tier={o.tier}
                      data-engine={o.engine}
                      onMouseEnter={() => {
                        window.clearTimeout(leave.current);
                        setHover(keyOf(o));
                      }}
                      onClick={() => {
                        onChoose({ engine: o.engine, modelTier: o.tier });
                        close();
                      }}
                      className={cn(OPTION_ROW, isCurrent(o) ? "bg-foreground/[0.06]" : "hover:bg-foreground/[0.04] focus-visible:bg-foreground/[0.04]")}
                    >
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-keycap border border-border bg-foreground/[0.04]">{markOf(o.engine)}</span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body font-medium text-foreground">{o.title}</span>
                        <span className="mt-0.5 block truncate text-note text-muted-foreground">
                          {o.sub}
                          {o.warning && <span className="text-frontier-ink"> · {o.warning}</span>}
                        </span>
                      </span>
                      {isCurrent(o) && <Icon name="check" weight="bold" size={14} className="shrink-0 text-foreground/70" />}
                    </button>
                  ))
                )}
              </div>
            ))}
          </div>
          {hovered && (
            <div className="absolute bottom-0 left-full pl-2" onMouseEnter={() => window.clearTimeout(leave.current)}>
              <div className="k-overlay flex w-[248px] animate-fade-in flex-col gap-1 rounded-overlay p-1.5" data-model-card={hovered.tier} data-model-card-engine={hovered.engine}>
                <div className="px-2.5 pb-1 pt-1 text-body font-medium text-foreground">{hovered.title}</div>
                <div className="px-2.5 pb-1 text-note font-medium text-muted-foreground">Reasoning</div>
                {hovered.efforts ? (
                  <div role="radiogroup" aria-label="Reasoning">
                    {hovered.efforts.map((id) => {
                      const on = isCurrent(hovered) && id === shownEffort;
                      return (
                        <button
                          key={id}
                          type="button"
                          role="radio"
                          aria-checked={on}
                          onClick={() => {
                            onChoose({ engine: hovered.engine, modelTier: hovered.tier, effort: id });
                            close();
                          }}
                          className={cn(
                            "flex h-8 w-full items-center gap-2 rounded-keycap px-2.5 text-left text-body outline-none transition-colors duration-150",
                            on ? "bg-surface-hover font-medium text-foreground" : "text-foreground/80 hover:bg-foreground/[0.04]",
                          )}
                        >
                          <span className="flex-1">{EFFORTS.find((e) => e.id === id)?.label}</span>
                          {on && <Icon name="check" weight="bold" size={13} className="text-foreground/70" />}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="px-2.5 pb-1.5 text-note leading-[18px] text-muted-foreground">This model answers without a thinking step, so there is no level to pick.</p>
                )}
                {hovered.spec.length > 0 && (
                  <div className="mt-0.5 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 rounded-keycap bg-foreground/[0.03] px-2.5 py-2.5 text-note">
                    {hovered.spec.map(([k, v]) => (
                      <Fragment key={k}>
                        <span className="text-muted-foreground">{k}</span>
                        <span className="max-w-[140px] truncate text-right tabular-nums text-foreground/85">{v}</span>
                      </Fragment>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </PickerShell>
  );
}

/** The run-location label: "This Mac" on macOS. */
const machineName = () => (/Mac/i.test(navigator.platform || navigator.userAgent) ? "This Mac" : "This computer");

/** Where the chat runs. Kestrel has one place, this computer, so the popover says so instead of offering a choice. */
export function EnvironmentPicker({ workspaceName }: { workspaceName: string | null }) {
  const name = machineName();
  return (
    <PickerShell
      align="start"
      trigger={
        <button type="button" className={TRIGGER} aria-label={`Runs on: ${name}`} title={`Runs on: ${name}`} data-environment-trigger>
          <Icon name="laptop" weight="duotone" className={cn("size-[15px] shrink-0", TONES.zinc.icon)} />
          <span className="hidden truncate @[408px]/modes:inline">{name}</span>
          <Icon name="chevron-down" weight="bold" className="size-3 shrink-0 opacity-50" />
        </button>
      }
    >
      {() => (
        <div data-environment-menu>
          <div className={TITLE}>Runs on</div>
          <div className={cn(OPTION_ROW, "cursor-default bg-foreground/[0.06]")}>
            <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-keycap border", TONES.zinc.tile)}>
              <Icon name="laptop" weight="duotone" className={cn("size-[15px]", TONES.zinc.icon)} />
            </span>
            <span className="min-w-0 flex-1">
              <span className={cn("text-body font-medium", TONES.zinc.text)}>{name}</span>
              <span className="mt-0.5 block text-note leading-snug text-muted-foreground">
                Runs straight on this computer{workspaceName ? `, in the ${workspaceName} folder` : ""}. Agents read and change your files there.
              </span>
            </span>
            <Icon name="check" weight="bold" size={14} className="shrink-0 text-foreground/70" />
          </div>
          <p className="px-2.5 pb-1 pt-2 text-note leading-[1.45] text-muted-foreground">Kestrel has no sandbox or cloud runner, so every chat runs here.</p>
        </div>
      )}
    </PickerShell>
  );
}

interface Choice<T extends string> {
  id: T;
  label: string;
  desc: string;
  tone: Tone;
  icon: string;
}

function ChoicePicker<T extends string>({ title, value, options, onChange, disabled, disabledWhy, fold }: { title: string; value: T; options: Choice<T>[]; onChange: (v: T) => void; disabled?: boolean; disabledWhy?: string; fold: "first" | "last" }) {
  const current = options.find((o) => o.id === value) ?? options[0];
  const tone = TONES[current.tone];
  return (
    <PickerShell
      align="end"
      trigger={
        <button type="button" className={TRIGGER} aria-label={title} title={disabled ? disabledWhy : `${title}: ${current.label}`} disabled={disabled} data-picker={title}>
          <Icon name={current.icon} weight="duotone" className={cn("size-[15px] shrink-0", tone.icon)} />
          <span className={cn("hidden truncate", fold === "first" ? "@[408px]/modes:inline" : "@[328px]/modes:inline")}>{current.label}</span>
          <Icon name="chevron-down" weight="bold" className="size-3 shrink-0 opacity-50" />
        </button>
      }
    >
      {(close) => (
        <div role="listbox" aria-label={title}>
          <div className={TITLE}>{title}</div>
          {options.map((o) => {
            const t = TONES[o.tone];
            return (
              <button
                key={o.id}
                type="button"
                role="option"
                aria-selected={o.id === value}
                data-choice={o.id}
                onClick={() => {
                  if (o.id !== value) onChange(o.id);
                  close();
                }}
                className={cn(OPTION_ROW, o.id === value ? "bg-foreground/[0.06]" : "hover:bg-foreground/[0.04] focus-visible:bg-foreground/[0.04]")}
              >
                <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-keycap border", t.tile)}>
                  <Icon name={o.icon} weight="duotone" className={cn("size-[15px]", t.icon)} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className={cn("text-body font-medium", t.text)}>{o.label}</span>
                  <span className="mt-0.5 block text-note leading-snug text-muted-foreground">{o.desc}</span>
                </span>
                {o.id === value && <Icon name="check" weight="bold" size={14} className="shrink-0 text-foreground/70" />}
              </button>
            );
          })}
        </div>
      )}
    </PickerShell>
  );
}

type Mode = "act" | "plan";

const MODES: Record<ChatEngineId, Choice<Mode>[]> = {
  pi: [
    { id: "act", label: "Act", desc: "Does the work: edits files, runs commands and Python, sends out the crew.", tone: "blue", icon: "zap" },
    { id: "plan", label: "Plan", desc: "Reads and proposes a plan. Its editing, command and crew tools are off.", tone: "amber", icon: "eye" },
  ],
  "claude-code": [
    { id: "act", label: "Act", desc: "Does the work with Claude Code's tools, as far as the autonomy you pick allows.", tone: "blue", icon: "zap" },
    { id: "plan", label: "Plan", desc: "Claude Code's plan mode: reads and proposes, changes nothing.", tone: "amber", icon: "eye" },
  ],
};

const AUTONOMY: Choice<PermissionMode>[] = [
  { id: "acceptEdits", label: "Edit files", desc: "Edits files freely. Commands outside your allow list are skipped.", tone: "emerald", icon: "pencil" },
  { id: "auto", label: "Auto", desc: "Claude judges what's safe and keeps going.", tone: "blue", icon: "zap" },
  { id: "dontAsk", label: "Allow list only", desc: "Runs only what your Claude settings already allow.", tone: "zinc", icon: "shield-check" },
];

/**
 * Mode and autonomy share the chat's `permissionMode`: `plan` is the Plan mode, any other value is Act with that
 * autonomy. Act goes back to the last autonomy picked (`autonomy`). The pi engine has no approvals to tune, so only
 * Claude Code chats get the autonomy picker.
 */
export function ModeAndAutonomy({ engine, permissionMode, autonomy, onChange }: { engine: ChatEngineId; permissionMode: PermissionMode; autonomy: PermissionMode; onChange: (permissionMode: PermissionMode) => void }) {
  const plan = permissionMode === "plan";
  const kept = AUTONOMY.some((a) => a.id === autonomy) ? autonomy : "acceptEdits";
  return (
    <>
      <ChoicePicker<Mode> title="Mode" fold="first" value={plan ? "plan" : "act"} options={MODES[engine]} onChange={(m) => onChange(m === "plan" ? "plan" : kept)} />
      {engine === "claude-code" && (
        <ChoicePicker<PermissionMode>
          title="Autonomy"
          fold="last"
          value={plan ? kept : permissionMode}
          options={AUTONOMY}
          onChange={onChange}
          disabled={plan}
          disabledWhy="Plan mode changes nothing, so autonomy waits until you switch back to Act"
        />
      )}
    </>
  );
}
