import { type FormEvent, useEffect, useState } from "react";
import { toast } from "sonner";
import { type CascadeConfig, type CascadePurpose, CLAUDE_TIERS, type JailKind, type ModelSource } from "../../../shared/swarm.js";
import type { ModelTier } from "../../../shared/types.js";
import { swarmApi } from "../../lib/swarm-api.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { usePoll } from "../channels/people.js";
import { fmtUsd } from "../../../shared/swarm-format.js";
import { Button } from "../ui/button.js";
import { Field, INPUT } from "../ui/field.js";
import { Meter } from "../ui/meter.js";
import { Loading, Notice, Page, PageHeading, Panel, SectionHead, Stat, StatStrip } from "../ui/page.js";
import { Segmented, Switch } from "../ui/primitives.js";
import { type ExplorerForm, explorerForms, explorerProblem, Explorers, explorersOf } from "./explorers.js";

const TIERS: ModelTier[] = ["economy", "balanced", "frontier"];
const PURPOSES: Array<{ id: CascadePurpose; label: string; what: string }> = [
  { id: "explore", label: "Explore", what: "Workers writing candidate changes. It moves up a tier when progress stalls." },
  { id: "audit", label: "Audit", what: "The reviewer that reads a winning change for cheating, when a program turns it on." },
  { id: "synthesis", label: "Synthesis", what: "Combining winners that cannot be promoted on their own." },
];

const JAIL: Record<JailKind, { label: string; text: string; safe: boolean }> = {
  "sandbox-exec": { label: "macOS sandbox", text: "Candidate code runs in a sandbox that denies everything it was not given, so it cannot read your files, the verifier or the holdout.", safe: true },
  bwrap: { label: "Linux bubblewrap", text: "Candidate code runs with a read-only system and your home hidden, but it can still read the rest of the system.", safe: true },
  none: { label: "No jail", text: "This machine has no sandbox, so code a worker writes could read the verifier's hidden files and anything else you can.", safe: false },
};

export interface CapForm {
  stagnationWaves: string;
  perRunCapUsd: string;
  dailyCapUsd: string;
}

export interface CapProblems {
  stagnationWaves?: string;
  perRunCapUsd?: string;
  dailyCapUsd?: string;
}

export function capProblems(f: CapForm): CapProblems {
  const out: CapProblems = {};
  const waves = Number(f.stagnationWaves);
  if (!/^\d+$/.test(f.stagnationWaves.trim()) || waves < 1 || waves > 50) out.stagnationWaves = "Stagnation must be a whole number of waves from 1 to 50.";
  const perRun = Number(f.perRunCapUsd);
  const daily = Number(f.dailyCapUsd);
  if (!f.perRunCapUsd.trim() || !Number.isFinite(perRun) || perRun < 0 || perRun > 100_000) out.perRunCapUsd = "The per-run cap must be an amount in USD from 0 to 100,000.";
  if (!f.dailyCapUsd.trim() || !Number.isFinite(daily) || daily < 0 || daily > 1_000_000) out.dailyCapUsd = "The daily cap must be an amount in USD from 0 to 1,000,000.";
  if (!out.perRunCapUsd && !out.dailyCapUsd && perRun > daily) out.perRunCapUsd = "The per-run cap cannot be more than the daily cap.";
  return out;
}

const formOf = (c: CascadeConfig): CapForm => ({ stagnationWaves: String(c.stagnationWaves), perRunCapUsd: String(c.perRunCapUsd), dailyCapUsd: String(c.dailyCapUsd) });

function CascadePanel() {
  const cascade = useSwarm((s) => s.cascade);
  const refreshCascade = useSwarm((s) => s.refreshCascade);
  const setView = useApp((s) => s.setView);
  const [form, setForm] = useState<CapForm | null>(null);
  const auth = useApp((s) => s.auth);
  const [source, setSource] = useState<ModelSource>("connected");
  const [rules, setRules] = useState<CascadeConfig["rules"] | null>(null);
  const [explorers, setExplorers] = useState<ExplorerForm[]>([]);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const saved = cascade?.config;

  // The form follows the server until the owner starts editing it.
  const dirty = Boolean(saved && form && rules && (source !== saved.source || JSON.stringify(form) !== JSON.stringify(formOf(saved)) || JSON.stringify(rules) !== JSON.stringify(saved.rules) || JSON.stringify(explorers) !== JSON.stringify(explorerForms(saved.explorers))));
  const follow = (c: CascadeConfig) => {
    setForm(formOf(c));
    setSource(c.source);
    setRules(c.rules);
    setExplorers(explorerForms(c.explorers));
  };
  useEffect(() => {
    if (saved && !dirty) follow(saved);
  }, [saved, dirty]);

  if (!cascade || !saved || !form || !rules) return <Loading>Reading the cascade…</Loading>;
  const problems = capProblems(form);
  const shown = touched ? problems : {};
  const extraProblem = explorerProblem(explorers);

  async function save(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (Object.keys(problems).length || extraProblem || !saved || !form || !rules) return;
    setBusy(true);
    setRefusal(null);
    try {
      await swarmApi.setCascade({ ...saved, source, rules, explorers: explorersOf(explorers), stagnationWaves: Number(form.stagnationWaves), perRunCapUsd: Number(form.perRunCapUsd), dailyCapUsd: Number(form.dailyCapUsd) });
      await refreshCascade();
      setTouched(false);
      toast.success("Cascade saved", { description: "New runs use these rules and caps." });
    } catch (err) {
      setRefusal(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const set = (key: keyof CapForm) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [key]: e.target.value });
  return (
    <form onSubmit={(e) => void save(e)} className="flex flex-col gap-4">
      <div className="k-hairline flex flex-wrap items-center justify-between gap-3 rounded-overlay px-4 py-3" data-model-source={source}>
        <div className="min-w-[14rem] flex-1">
          <p className="text-body font-medium text-foreground">Runs use</p>
          <p className="k-meta mt-0.5 max-w-[64ch] leading-5">
            {source === "claude-code"
              ? "Your Claude subscription, through the official Claude Code app signed in as you. Runs count toward your plan's limits. Spend is shown at API prices, so the caps still hold a run back."
              : "The models you connected in Settings, billed by whoever provides them."}
          </p>
        </div>
        <Segmented
          aria-label="Runs use"
          value={source}
          onChange={(next) => !busy && setSource(next)}
          options={[
            { value: "connected", label: "Connected models" },
            { value: "claude-code", label: "Claude subscription" },
          ]}
        />
      </div>
      {source === "claude-code" && auth && !auth.loggedIn && (
        <Notice tone="warn" action={<Button type="button" size="sm" variant="soft" onClick={() => setView({ kind: "settings", section: "providers" })}>Open Providers</Button>}>
          {auth.installed ? "Claude Code is signed out, so no run can start on it. Sign in from Settings, Providers." : "Claude Code is not installed, so no run can start on it. Settings, Providers says how to install it."}
        </Notice>
      )}
      <div className="k-hairline overflow-hidden rounded-overlay" role="table" aria-label="Model cascade">
        <div role="row" className="k-kicker grid grid-cols-[7rem_9rem_1fr] items-center gap-3 border-b border-(--hairline) px-4 py-2 @min-[48rem]:grid-cols-[7rem_9rem_1fr_1.4fr]">
          <span role="columnheader">Job</span>
          <span role="columnheader">Tier</span>
          <span role="columnheader">Provider and model</span>
          <span role="columnheader" className="hidden @min-[48rem]:block">What it does</span>
        </div>
        <div className="divide-y divide-(--hairline)">
          {PURPOSES.map((p) => {
            const tier = rules[p.id];
            const model = source === "claude-code" ? CLAUDE_TIERS[tier] : saved.source === "connected" ? cascade.tiers?.[tier] : null;
            return (
              <div key={p.id} role="row" data-cascade-row={p.id} className="grid grid-cols-[7rem_9rem_1fr] items-center gap-3 px-4 py-2.5 @min-[48rem]:grid-cols-[7rem_9rem_1fr_1.4fr]">
                <span className="text-body font-medium text-foreground">{p.label}</span>
                <select aria-label={`${p.label} tier`} value={tier} disabled={busy} onChange={(e) => setRules({ ...rules, [p.id]: e.target.value as ModelTier })} className={cn(INPUT, "h-9 cursor-pointer py-0 pr-6")}>
                  {TIERS.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
                <span className="k-num min-w-0 truncate text-body">{model ? `${model.provider} · ${model.model}` : <span className="k-meta">{saved.source === source ? "No model connected for this tier" : "Your connected model, shown once you save"}</span>}</span>
                <span className="k-meta hidden @min-[48rem]:block">{p.what}</span>
              </div>
            );
          })}
        </div>
      </div>
      <div className="grid gap-4 @min-[48rem]:grid-cols-3">
        <Field label="Stagnation (waves)" hint="Explore moves up one tier after this many waves in a row with no promotion." error={shown.stagnationWaves}>
          <input aria-label="Stagnation waves" inputMode="numeric" value={form.stagnationWaves} onChange={set("stagnationWaves")} disabled={busy} className={cn(INPUT, "k-num")} />
        </Field>
        <Field label="Cap per run (USD)" hint="A run stops when its model calls would pass this." error={shown.perRunCapUsd}>
          <input aria-label="Cap per run in USD" inputMode="decimal" value={form.perRunCapUsd} onChange={set("perRunCapUsd")} disabled={busy} className={cn(INPUT, "k-num")} />
        </Field>
        <Field label="Cap per day (USD)" hint="Every run together, from midnight UTC." error={shown.dailyCapUsd}>
          <input aria-label="Cap per day in USD" inputMode="decimal" value={form.dailyCapUsd} onChange={set("dailyCapUsd")} disabled={busy} className={cn(INPUT, "k-num")} />
        </Field>
      </div>
      <Explorers value={explorers} onChange={setExplorers} disabled={busy} error={touched ? extraProblem : null} />
      {refusal && <Notice>Kestrel refused the change: {refusal}</Notice>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={() => setView({ kind: "settings", section: "providers" })}>
          Connect another provider
        </Button>
        <Button type="button" variant="soft" size="sm" disabled={!dirty || busy} onClick={() => { follow(saved); setTouched(false); setRefusal(null); }}>
          Discard changes
        </Button>
        <Button type="submit" size="sm" disabled={!dirty || busy}>
          {busy ? "Saving…" : "Save cascade"}
        </Button>
      </div>
    </form>
  );
}

function SafetyPanel() {
  const cascade = useSwarm((s) => s.cascade);
  const refreshCascade = useSwarm((s) => s.refreshCascade);
  const [busy, setBusy] = useState(false);
  if (!cascade) return null;
  const jail = JAIL[cascade.jail];
  async function toggle(allowUnjailed: boolean) {
    setBusy(true);
    try {
      await swarmApi.setSettings({ allowUnjailed });
      await refreshCascade();
    } catch (err) {
      toast.error("The setting did not change", { description: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <Panel title="Safety">
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-3">
          <span className={cn("k-pill mt-0.5", jail.safe ? "k-tone-ok" : "k-tone-bad")} data-jail={cascade.jail}>
            {jail.label}
          </span>
          <p className="text-body leading-6 text-foreground/90">{jail.text}</p>
        </div>
        <div className="flex items-start justify-between gap-4 border-t border-(--hairline) pt-4">
          <div className="min-w-0">
            <p className="text-body font-medium text-foreground">Allow runs without a jail</p>
            <p className="k-meta mt-0.5 max-w-[60ch] leading-5">Off by default. Turn it on only for programs you wrote yourself: with no jail, a worker's code could read the verifier's hidden files and the rest of your disk.</p>
          </div>
          <Switch aria-label="Allow runs without a jail" checked={cascade.settings.allowUnjailed} disabled={busy} onCheckedChange={(v) => void toggle(v)} />
        </div>
        {!jail.safe && !cascade.settings.allowUnjailed && <Notice tone="warn">This machine has no jail and the switch is off, so no run can start here until you turn it on.</Notice>}
      </div>
    </Panel>
  );
}

function Ledger() {
  const lines = useSwarm((s) => s.cascade?.ledger) ?? [];
  if (lines.length === 0) return <p className="k-meta">No model call has been charged yet. Each call a run makes is listed here, newest first.</p>;
  return (
    <div className="k-hairline overflow-x-auto rounded-overlay" role="table" aria-label="Recent ledger lines">
      <div role="row" className="k-kicker grid min-w-[44rem] grid-cols-[5rem_6.5rem_5rem_5.5rem_1fr_6rem_5rem] items-center gap-3 border-b border-(--hairline) px-4 py-2">
        <span role="columnheader">Time</span>
        <span role="columnheader">Run</span>
        <span role="columnheader">Job</span>
        <span role="columnheader">Tier</span>
        <span role="columnheader">Model</span>
        <span role="columnheader" className="text-right">Tokens in/out</span>
        <span role="columnheader" className="text-right">Cost</span>
      </div>
      <div className="min-w-[44rem] divide-y divide-(--hairline)">
        {lines.map((l, i) => (
          <div key={`${l.at}-${i}`} role="row" data-ledger-line className="grid grid-cols-[5rem_6.5rem_5rem_5.5rem_1fr_6rem_5rem] items-center gap-3 px-4 py-1.5 text-note">
            <span className="k-num text-muted-foreground">{new Date(l.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
            <span className="k-num truncate">{l.runId}</span>
            <span>{l.purpose}</span>
            <span>{l.tier ?? "extra"}</span>
            <span className="k-num truncate text-muted-foreground">{l.model}</span>
            <span className="k-num text-right">{l.inputTokens.toLocaleString()} / {l.outputTokens.toLocaleString()}</span>
            <span className={cn("k-num text-right", (l.status === "failed" || l.overrun) && "text-fault-ink")} title={l.status === "failed" ? "The call failed and was charged what it reported" : l.overrun ? "It cost more than the price table said" : undefined}>
              {fmtUsd(l.costUsd)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function BudgetPage() {
  const cascade = useSwarm((s) => s.cascade);
  const error = useSwarm((s) => s.errors.cascade);
  const refreshAll = useSwarm((s) => s.refreshAll);
  usePoll(refreshAll, 3000);
  const spend = cascade?.spend;
  return (
    <Page>
      <PageHeading title="Models and budget" sub="Which model does which job, how much a run and a day may spend, and how safely candidate code runs on this machine." />
      {error && (
        <Notice action={<Button size="sm" variant="soft" onClick={() => void refreshAll()}>Retry</Button>}>
          Kestrel could not read the cascade: {error}. Check that Kestrel is still running, then retry.
        </Notice>
      )}
      {cascade?.problem && <Notice>The saved cascade file could not be read: {cascade.problem}. No run can start until you save the cascade below, which replaces that file.</Notice>}
      {!cascade ? (
        !error && <Loading>Reading the budget…</Loading>
      ) : (
        <>
          <StatStrip>
            <Stat label="Spent today" value={fmtUsd(spend!.dayUsd)} caption={`of ${fmtUsd(spend!.dayCapUsd)} a day`} tone={spend!.dayUsd >= spend!.dayCapUsd * 0.9 && spend!.dayCapUsd > 0 ? "bad" : undefined} />
            <Stat label="Model calls today" value={spend!.calls} caption="Settled in the ledger" />
            <Stat label="Cap per run" value={fmtUsd(cascade.config.perRunCapUsd)} caption="Each run stops at this" />
            <Stat label="Cap per day" value={fmtUsd(cascade.config.dailyCapUsd)} caption="All runs together" />
          </StatStrip>
          <Panel title="Spend against the caps">
            <div className="flex flex-col gap-4" data-spend-meters>
              <div>
                <div className="k-num mb-1.5 flex justify-between text-body">
                  <span className="font-medium">Today</span>
                  <span data-spend-day>
                    {fmtUsd(spend!.dayUsd)} of {fmtUsd(spend!.dayCapUsd)}
                  </span>
                </div>
                <Meter value={spend!.dayUsd} cap={spend!.dayCapUsd} label="Spend today against the daily cap" />
              </div>
              {spend!.runs.length === 0 ? (
                <p className="k-meta">No run has spent anything yet. Each run gets its own meter against its cap once it starts.</p>
              ) : (
                spend!.runs.map((r) => (
                  <div key={r.runId} data-spend-run={r.runId}>
                    <div className="k-num mb-1.5 flex justify-between text-body">
                      <span className="font-medium">{r.runId}</span>
                      <span>
                        {fmtUsd(r.usd)} of {fmtUsd(r.capUsd)}, {r.calls} {r.calls === 1 ? "call" : "calls"}
                      </span>
                    </div>
                    <Meter value={r.usd} cap={r.capUsd} label={`Spend of run ${r.runId} against its cap`} />
                  </div>
                ))
              )}
            </div>
          </Panel>
          <SectionHead label="Cascade" hint="Which models runs use, and which tier each job runs on." />
          <CascadePanel />
          <SafetyPanel />
          <SectionHead label="Recent ledger lines" hint="The latest settled model calls." />
          <Ledger />
        </>
      )}
    </Page>
  );
}
