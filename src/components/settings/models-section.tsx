import { type ReactNode, useEffect, useId, useState } from "react";
import { MODEL_TIER_CONFIG } from "../../../shared/agents.js";
import type { ApiKeyState, ModelTestResult, ProviderChoice, TierEdit, TierModelInfo } from "../../../shared/types.js";
import { api } from "../../lib/api.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { useModels } from "../../store/models.js";
import { Button, Dot } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { IconTile } from "../ui/primitives.js";
import { Combobox } from "./combobox.js";
import { SettingSection } from "./setting-primitives.js";

// Settings → Models: one card per tier with its
// provider, model id, base URL and key, a Test that makes one short call, and Save. Saved keys are never sent here.

const INPUT =
  "k-recess-soft flex h-9 w-full rounded-keycap px-3 py-1.5 text-body text-foreground transition-[border-color,box-shadow] duration-150 ease-out-soft placeholder:text-muted-foreground/70 hover:border-border-strong focus-visible:border-border-strong focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-45";

const TIER_USE: Record<TierModelInfo["tier"], string> = {
  frontier: "Ambiguous, novel, difficult or consequential work.",
  balanced: "Routine professional work. New chats start here.",
  economy: "Clear, bounded, low-risk work, and the crew's quick lookups.",
};

function keyLine(key: ApiKeyState, provider: string): string {
  switch (key.kind) {
    case "saved":
      return `A key is saved for ${provider}. Saved keys are never shown.`;
    case "env":
      return `The key is read from the environment variable ${key.name}.`;
    case "command":
      return "The key comes from a command in models.json. Edit the file to change it.";
    case "pi":
      return `pi supplies the key (${key.source}).`;
    case "connected":
      return `${provider} is connected in Settings → Providers (${key.via === "sign-in" ? "signed in" : "a pasted key"}). Kestrel never shows it.`;
    case "missing":
      return `${provider} is not connected, so its requests will fail. Connect it in Settings → Providers.`;
    case "none":
      return "No key. A local server does not need one.";
  }
}

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="block font-sans text-note font-medium text-muted-foreground">
        {label}
      </label>
      {children(id)}
    </div>
  );
}

interface Form {
  provider: string;
  model: string;
  baseUrl: string;
  apiKey: string;
}

const formOf = (t: TierModelInfo): Form => ({ provider: t.provider, model: t.model, baseUrl: t.baseUrl ?? "", apiKey: "" });

/** The edit a form makes. A base URL goes along only when the owner typed one, so a built-in provider keeps its own. */
function editOf(form: Form, t: TierModelInfo): TierEdit {
  const baseUrl = form.baseUrl.trim();
  const typedUrl = baseUrl && (baseUrl !== (t.baseUrl ?? "") || form.provider.trim() !== t.provider);
  return { provider: form.provider.trim(), model: form.model.trim(), ...(typedUrl ? { baseUrl } : {}), ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}) };
}

function TierCard({ info, choices }: { info: TierModelInfo; choices: ProviderChoice[] }) {
  const save = useModels((s) => s.save);
  const [form, setForm] = useState<Form>(() => formOf(info));
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [test, setTest] = useState<ModelTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const saved = formOf(info);
  const savedKey = JSON.stringify(saved);
  useEffect(() => setForm(JSON.parse(savedKey) as Form), [savedKey]);

  const name = MODEL_TIER_CONFIG[info.tier].label;
  const dirty = (Object.keys(form) as Array<keyof Form>).some((k) => form[k].trim() !== saved[k]);
  const setField = (k: keyof Form, value: string) => {
    setForm((f) => ({ ...f, [k]: value, ...(k === "provider" && value.trim() !== info.provider ? { baseUrl: "" } : {}) }));
    setTest(null);
    setError(null);
  };
  const set = (k: keyof Form) => (e: { target: { value: string } }) => setField(k, e.target.value);
  const choice = choices.find((c) => c.name === form.provider.trim());
  // A connected pi provider brings its own endpoint and credentials, so its card hides the base URL and key fields.
  const connected = choice?.source === "connected";
  const customName = () => {
    const taken = new Set(choices.map((c) => c.name));
    let name = "custom";
    for (let n = 2; taken.has(name); n++) name = `custom-${n}`;
    return name;
  };
  const others = info.sharedWith.map((t) => MODEL_TIER_CONFIG[t].label).join(" and ");

  async function run(kind: "save" | "test") {
    setBusy(kind);
    setError(null);
    try {
      if (kind === "test") setTest(await api.testTier(info.tier, dirty ? editOf(form, info) : undefined));
      else {
        await save(info.tier, editOf(form, info));
        setTest(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="k-hairline overflow-hidden rounded-overlay" data-tier-card={info.tier}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-2.5 px-4 py-3.5">
        <IconTile size="md" icon={<Icon name="cpu" />} />
        <div className="min-w-[12rem] flex-1">
          <h3 className="font-sans text-body font-medium leading-5 text-foreground">{name}</h3>
          <p className="mt-0.5 font-sans text-note leading-[1.45] text-muted-foreground">{TIER_USE[info.tier]}</p>
        </div>
        <span className="flex items-center gap-1.5 text-note text-muted-foreground" data-tier-status={info.answers ? "answers" : "down"} title={info.probeError}>
          <Dot tone={info.answers ? "active" : "pending"} />
          {info.answers ? "Answering" : `Not answering${info.probeError ? ` · ${info.probeError}` : ""}`}
        </span>
        <Button variant="soft" size="sm" disabled={busy !== null} onClick={() => void run("test")}>
          <Icon name={busy === "test" ? "loader-2" : "activity"} className={cn(busy === "test" && "animate-spin")} />
          Test
        </Button>
      </div>
      <div className="grid gap-4 border-t border-(--hairline) px-4 py-4 @min-[36rem]/settings:grid-cols-2">
        <Field label="Provider">
          {(id) => (
            <Combobox
              id={id}
              value={form.provider}
              onChange={(v) => setField("provider", v)}
              options={choices.map((c) => ({ value: c.name, label: c.source === "connected" ? c.label : undefined, group: c.source === "connected" ? "Connected" : "In models.json" }))}
              action={{ label: "Custom OpenAI-compatible server…", run: () => setForm((f) => ({ ...f, provider: customName(), model: "", baseUrl: "" })) }}
              className={cn(INPUT, "font-mono text-note")}
            />
          )}
        </Field>
        <Field label="Model ID">
          {(id) => (
            <Combobox
              id={id}
              value={form.model}
              onChange={(v) => setField("model", v)}
              options={(choice?.models ?? []).map((m) => ({ value: m.id, label: m.name !== m.id ? m.name : undefined }))}
              className={cn(INPUT, "font-mono text-note")}
            />
          )}
        </Field>
        {!connected && (
          <Field label="Base URL">
            {(id) => (
              <input id={id} type="url" value={form.baseUrl} onChange={set("baseUrl")} placeholder="https://provider.example/v1" spellCheck={false} autoComplete="off" className={cn(INPUT, "font-mono text-note")} />
            )}
          </Field>
        )}
        {!connected && (
          <Field label="API key">
            {(id) => (
              <input
                id={id}
                type="password"
                value={form.apiKey}
                onChange={set("apiKey")}
                placeholder={info.key.kind === "saved" ? "Blank keeps the saved key" : "API key (optional)"}
                autoComplete="new-password"
                className={INPUT}
              />
            )}
          </Field>
        )}
        <p className="flex items-start gap-2 font-sans text-note leading-[1.45] text-muted-foreground @min-[36rem]/settings:col-span-2" data-key-state={info.key.kind}>
          <Icon name="key-round" className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {connected && form.provider.trim() !== info.provider
              ? `Uses your ${choice.label} connection from Settings → Providers.`
              : !choice && form.provider.trim() && form.provider.trim() !== info.provider
                ? `${form.provider.trim()} is new. Give it the base URL of an OpenAI-compatible server, and a key if it needs one.`
                : keyLine(info.key, info.provider)}
            {others && !connected && ` ${info.provider} also serves ${others}, so a base URL or key change applies there too. Give this tier its own provider name to keep them apart.`}
          </span>
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-(--hairline) px-4 py-3">
        <span className="min-w-0 font-sans text-note" role="status" data-test-result={test ? (test.ok ? "ok" : "failed") : undefined}>
          {error ? (
            <span className="text-fault-ink">{error}</span>
          ) : test ? (
            test.ok ? (
              <span className="text-foreground/80">
                Answered in {(test.ms / 1000).toFixed(1)} s{test.reply ? `: “${test.reply}”` : ""}
              </span>
            ) : (
              <span className="text-fault-ink">Did not answer: {test.error}</span>
            )
          ) : (
            <span className="text-muted-foreground">
              {info.provider}/{info.model}
              {info.baseUrl ? ` at ${info.baseUrl}` : ""}
            </span>
          )}
        </span>
        <span className="flex items-center gap-2">
          {dirty && (
            <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => setForm(formOf(info))}>
              Cancel
            </Button>
          )}
          <Button size="sm" disabled={!dirty || busy !== null} onClick={() => void run("save")}>
            {busy === "save" ? "Saving…" : "Save changes"}
          </Button>
        </span>
      </div>
    </div>
  );
}

export function ModelsSection() {
  const view = useModels((s) => s.view);
  const loadError = useModels((s) => s.error);
  const load = useModels((s) => s.load);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <SettingSection
      id="models"
      icon={<Icon name="cpu" />}
      title="Models"
      description="Each task goes to the tier that fits it. Pick the model behind each tier."
      separateCards
      actions={
        <Button
          variant="soft"
          size="sm"
          disabled={refreshing}
          onClick={() => {
            setRefreshing(true);
            void load().finally(() => setRefreshing(false));
          }}
        >
          <Icon name="rotate-ccw" />
          Refresh
        </Button>
      }
    >
      <div className="rounded-plate bg-foreground/[0.035] px-4 py-3 font-sans text-note leading-[1.5] text-muted-foreground dark:bg-foreground/[0.03]" data-models-intro>
        The local model is optional. Connect an account in{" "}
        <button
          type="button"
          onClick={() => useApp.getState().setView({ kind: "settings", section: "providers" })}
          className="font-medium text-foreground underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground/60"
        >
          Settings → Providers
        </button>{" "}
        and Kestrel moves every tier still on the local model to it. Until then, tiers run on a free model on this Mac: Qwen3 1.7B, served by llama-server on
        127.0.0.1:8080. Kestrel starts it with <code className="font-mono text-note text-foreground/80">scripts/model-server.sh</code> the first time a chat
        needs it, stops it after 10 idle minutes, and keeps it off while no tier uses it. A tier can also point at any provider pi knows, or at any
        OpenAI-compatible server.
        {view && (
          <>
            {" "}
            Saved in <code className="font-mono text-note text-foreground/80">{view.file}</code>. Open chats switch over from their next step.
          </>
        )}
      </div>
      {loadError && !view && <p className="px-1 font-sans text-note text-fault-ink">Could not load models: {loadError}</p>}
      {view?.tiers.map((t) => <TierCard key={t.tier} info={t} choices={view.choices} />)}
    </SettingSection>
  );
}
