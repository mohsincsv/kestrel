import { type ReactNode, useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { MODEL_TIER_CONFIG } from "../../../shared/agents.js";
import type { ChatEngineId, ConnectionState, ModelTier, ProviderView } from "../../../shared/types.js";
import { api } from "../../lib/api.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { modelName, signingIn, tookOver, tookOverText, useProviders } from "../../store/providers.js";
import { Button, Dot } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { IconTile, Segmented } from "../ui/primitives.js";
import { SettingSection } from "./setting-primitives.js";

// Settings → Providers: the owner's own accounts. ChatGPT and OpenRouter sign in through
// pi's flows in the browser, keys are pasted once and never shown again, and the Claude plan runs through Claude Code.

type PiCard = Extract<ProviderView, { kind: "pi" }>;

const INPUT =
  "k-recess-soft flex h-9 w-full min-w-0 rounded-keycap px-3 py-1.5 text-body text-foreground transition-[border-color,box-shadow] duration-150 ease-out-soft placeholder:text-muted-foreground/70 hover:border-border-strong focus-visible:border-border-strong focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-45";
const LINE = "font-sans text-note leading-[1.5] text-muted-foreground";

const COPY: Record<PiCard["id"], { icon: string; blurb: string; keyLabel?: string }> = {
  chatgpt: {
    icon: "sparkles",
    blurb: "Use your ChatGPT plan. OpenAI runs this sign-in for apps like Kestrel, and requests go straight to OpenAI.",
  },
  openrouter: {
    icon: "route",
    blurb: "Sign in and OpenRouter hands Kestrel a key you control. You can see and revoke it on openrouter.ai. A key you paste works too.",
    keyLabel: "OpenRouter key",
  },
  anthropic: {
    icon: "key-round",
    blurb:
      "A key from the Claude Console, for chats on Kestrel's own engine. Max, Ultra and Team plans include monthly API credits, and a key from your linked Console organization draws on them.",
    keyLabel: "Anthropic API key",
  },
};

function stateWords(state: ConnectionState): string {
  if (!state.connected) return "Not connected";
  switch (state.via) {
    case "sign-in":
      return "Connected · signed in";
    case "key":
      return "Connected · key saved";
    case "environment":
      return `Connected · from ${state.detail}`;
    case "models.json":
      return "Connected · key in models.json";
  }
}

const EVERY_TIER: readonly ModelTier[] = ["frontier", "balanced", "economy"];

function tierUseWords({ name, usedBy }: PiCard): string {
  if (usedBy.length === EVERY_TIER.length) return `Kestrel uses ${name} for every tier.`;
  if (!usedBy.length) return `No tier uses ${name} yet.`;
  return `Kestrel uses ${name} for ${EVERY_TIER.filter((t) => usedBy.includes(t)).map((t) => MODEL_TIER_CONFIG[t].label).join(" and ")}.`;
}

function footer({ state, modelCount }: PiCard, localTiers: number): string {
  if (!state.connected) return `${modelCount} models once connected.${localTiers ? " Connecting it puts it on every tier still on the local model." : ""}`;
  if (state.via === "environment") return `This key comes from the ${state.detail} environment variable. Change or remove it there.`;
  if (state.via === "models.json") return `This key is written in ${state.detail}. Change or remove it there.`;
  return `${modelCount} models to pick from in Settings → Models. Kestrel keeps the credential in its own pi folder and never shows it.`;
}

function Status({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <span className="flex items-center gap-1.5 text-note text-muted-foreground" data-connection={on ? "connected" : "disconnected"}>
      <Dot tone={on ? "active" : "idle"} />
      {children}
    </span>
  );
}

function CardShell({ id, icon, title, blurb, status, actions, children }: { id: string; icon: string; title: string; blurb: ReactNode; status: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <div className="k-hairline overflow-hidden rounded-overlay" data-provider-card={id}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-2.5 px-4 py-3.5">
        <IconTile size="md" icon={<Icon name={icon} />} />
        <div className="min-w-[12rem] flex-1">
          <h3 className="font-sans text-body font-medium leading-5 text-foreground">{title}</h3>
          <p className="mt-0.5 max-w-[68ch] text-pretty font-sans text-note leading-[1.45] text-muted-foreground">{blurb}</p>
        </div>
        {status}
        {actions && <span className="flex items-center gap-2">{actions}</span>}
      </div>
      {children}
    </div>
  );
}

function Section({ children }: { children: ReactNode }) {
  return <div className="space-y-3 border-t border-(--hairline) px-4 py-3.5">{children}</div>;
}

/** Opens a tab inside the click, so the browser allows it, then points it at the sign-in page once the bridge knows it. */
async function signIn(card: PiCard, apply: ReturnType<typeof useProviders.getState>["apply"]): Promise<void> {
  const tab = window.open("", "_blank");
  try {
    const view = await apply(api.startProviderLogin(card.id));
    const login = view.providers.find((p): p is PiCard => p.id === card.id && p.kind === "pi")?.login;
    if (tab && login?.status === "waiting") {
      tab.opener = null;
      tab.location.href = login.url;
    } else tab?.close();
  } catch (err) {
    tab?.close();
    throw err;
  }
}

function PiProviderCard({ card, localTiers }: { card: PiCard; localTiers: number }) {
  const apply = useProviders((s) => s.apply);
  const [busy, setBusy] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [pasted, setPasted] = useState("");
  const [error, setError] = useState<string | null>(null);
  const keyId = useId();
  const pasteId = useId();
  const copy = COPY[card.id];
  const { state, login } = card;
  const removable = state.connected && (state.via === "sign-in" || state.via === "key");

  async function act(name: string, fn: () => Promise<unknown>) {
    setBusy(name);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  const signInLabel = card.id === "chatgpt" ? "Sign in with ChatGPT" : "Sign in with OpenRouter";
  const loginOpen = login !== null && login.status !== "failed";

  return (
    <CardShell
      id={card.id}
      icon={copy.icon}
      title={card.label}
      blurb={copy.blurb}
      status={<Status on={state.connected}>{stateWords(state)}</Status>}
      actions={
        <>
          {removable && (
            <Button variant="soft" size="sm" disabled={busy !== null} onClick={() => void act("disconnect", () => apply(api.disconnectProvider(card.id)))}>
              <Icon name="link-2-off" />
              Disconnect
            </Button>
          )}
          {card.signIn && !loginOpen && (
            <Button size="sm" variant={state.connected ? "soft" : "default"} disabled={busy !== null} onClick={() => void act("sign-in", () => signIn(card, apply))}>
              <Icon name={busy === "sign-in" ? "loader-2" : "log-in"} className={cn(busy === "sign-in" && "animate-spin")} />
              {state.connected ? "Sign in again" : signInLabel}
            </Button>
          )}
        </>
      }
    >
      {login && (
        <Section>
          <div className="flex flex-wrap items-center justify-between gap-3" data-login={login.status}>
            <p className={cn(LINE, "flex min-w-0 items-center gap-2", login.status === "failed" && "text-fault-ink")}>
              {login.status !== "failed" && <Icon name="loader-2" className="size-3.5 shrink-0 animate-spin" />}
              {login.status === "starting" && "Opening the sign-in page…"}
              {login.status === "waiting" && (
                <span>
                  Finish signing in on the page that opened in your browser.{" "}
                  <a href={login.url} target="_blank" rel="noopener noreferrer" className="font-medium text-foreground underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground/60">
                    Open it again
                  </a>
                </span>
              )}
              {login.status === "finishing" && "Finishing the sign-in…"}
              {login.status === "failed" && `Sign-in failed: ${login.error}`}
            </p>
            <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void act("cancel", () => apply(api.cancelProviderLogin(card.id)))}>
              {login.status === "failed" ? "Dismiss" : "Cancel"}
            </Button>
          </div>
          {login.status === "waiting" && login.pasteHint && (
            <form
              className="space-y-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                void act("paste", async () => {
                  await apply(api.pasteProviderLogin(card.id, pasted));
                  setPasted("");
                });
              }}
            >
              <label htmlFor={pasteId} className="block font-sans text-note font-medium text-muted-foreground">
                If the page says it can't reach Kestrel, copy the address it ended on and paste it here
              </label>
              <div className="flex gap-2">
                <input id={pasteId} aria-label="Redirect address" value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder={`${login.pasteHint}?code=…`} spellCheck={false} autoComplete="off" className={cn(INPUT, "font-mono text-note")} />
                <Button type="submit" variant="soft" size="sm" className="h-9" disabled={!pasted.trim() || busy !== null}>
                  Use this address
                </Button>
              </div>
            </form>
          )}
        </Section>
      )}
      {state.connected && (
        <Section>
          <div className="flex flex-wrap items-center justify-between gap-3" data-tier-use={card.usedBy.length === EVERY_TIER.length ? "every" : card.usedBy.length ? "some" : "none"}>
            <p className={LINE}>
              {tierUseWords(card)}{" "}
              <button
                type="button"
                onClick={() => useApp.getState().setView({ kind: "settings", section: "models" })}
                className="font-medium text-foreground underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground/60"
              >
                Change it in Settings → Models
              </button>
            </p>
            {card.usedBy.length < EVERY_TIER.length && (
              <Button
                variant="soft"
                size="sm"
                disabled={busy !== null}
                title={EVERY_TIER.map((t) => `${MODEL_TIER_CONFIG[t].label}: ${modelName(card.picks[t].name)}`).join(" · ")}
                onClick={() =>
                  void act("use", async () => {
                    const view = await apply(api.useProviderForEveryTier(card.id));
                    const next = view.providers.find((p): p is PiCard => p.id === card.id && p.kind === "pi");
                    if (next) toast(tookOverText(next, EVERY_TIER));
                  })
                }
              >
                <Icon name={busy === "use" ? "loader-2" : "layers"} className={cn(busy === "use" && "animate-spin")} />
                Use for every tier
              </Button>
            )}
          </div>
        </Section>
      )}
      {card.pasteKey && (
        <Section>
          <form
            className="space-y-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              void act("key", async () => {
                const view = await apply(api.saveProviderKey(card.id, key));
                setKey("");
                const next = view.providers.find((p): p is PiCard => p.id === card.id && p.kind === "pi");
                // A key that took over tiers already has its toast, which says more.
                if (!next || !tookOver(card, next).length) toast(`${card.name} key saved`);
              });
            }}
          >
            <label htmlFor={keyId} className="block font-sans text-note font-medium text-muted-foreground">
              {card.signIn ? "Or paste a key" : "Paste a key"}
            </label>
            <div className="flex gap-2">
              <input
                id={keyId}
                aria-label={copy.keyLabel}
                type="password"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder={state.connected && state.via === "key" ? "A key is saved. Paste a new one to replace it" : card.id === "anthropic" ? "sk-ant-…" : "sk-or-…"}
                autoComplete="new-password"
                spellCheck={false}
                className={INPUT}
              />
              <Button type="submit" variant="soft" size="sm" className="h-9" disabled={!key.trim() || busy !== null}>
                Save key
              </Button>
            </div>
          </form>
        </Section>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-(--hairline) px-4 py-3">
        <span className={cn(LINE, error && "text-fault-ink")} role="status">
          {error ?? footer(card, localTiers)}
        </span>
      </div>
    </CardShell>
  );
}

function fmtPlan(sub: string | null, tier: string | null): string | null {
  const parts = [sub && sub.charAt(0).toUpperCase() + sub.slice(1), tier && tier.replace(/^default_claude_/, "").replace(/_/g, " ")].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

function ClaudeCodeCard({ label }: { label: string }) {
  const auth = useApp((s) => s.auth);
  const refreshAuth = useApp((s) => s.refreshAuth);
  const [busy, setBusy] = useState(false);
  const [defaultEngine, setDefaultEngine] = useState<ChatEngineId | null>(null);
  useEffect(() => {
    api.getConfig().then(
      ({ config }) => setDefaultEngine(config.defaultEngine),
      () => setDefaultEngine("pi"),
    );
  }, []);
  const plan = auth?.loggedIn ? fmtPlan(auth.subscriptionType, auth.planTier) : null;
  const status = !auth ? "Checking…" : !auth.installed ? "Claude Code is not installed" : auth.loggedIn ? `Signed in${auth.email ? ` as ${auth.email}` : ""}` : "Signed out";

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <CardShell
      id="claude-code"
      icon="square-terminal"
      title={label}
      blurb="Anthropic's terms let an app like Kestrel use your Claude plan through the official Claude Code app and bar it from holding your Claude login, so Kestrel runs that app signed in as you."
      status={<Status on={Boolean(auth?.loggedIn)}>{status}</Status>}
      actions={
        <>
          <Button variant="soft" size="sm" disabled={busy} onClick={() => void run(refreshAuth)}>
            <Icon name="rotate-ccw" />
            Refresh
          </Button>
          {auth?.installed && !auth.loggedIn && (
            <Button size="sm" disabled={busy} onClick={() => void run(async () => void toast((await api.launchClaudeLogin()).message))}>
              <Icon name="log-in" />
              Sign in with Claude
            </Button>
          )}
        </>
      }
    >
      <div className="border-t border-(--hairline) px-4 py-3">
        <p className={LINE}>
          {auth && !auth.installed
            ? auth.error ?? "Install Claude Code, then press Refresh."
            : `${plan ? `Plan: ${plan}. ` : ""}To sign out, run claude auth logout in a terminal, which signs Claude Code out everywhere on this Mac.`}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-(--hairline) px-4 py-3" data-default-engine={defaultEngine ?? undefined}>
        <div className="min-w-[12rem] flex-1">
          <p className="font-sans text-body font-medium text-foreground">New chats start on</p>
          <p className={cn(LINE, "mt-0.5")}>
            {defaultEngine === "claude-code"
              ? auth && !auth.loggedIn
                ? "Claude Code, once it is signed in. Until then its chats cannot answer."
                : "Claude Code, on your Claude plan. You can still switch an empty chat to Kestrel."
              : "Kestrel, on your tiers in Settings → Models. You can still switch an empty chat to Claude Code."}
          </p>
        </div>
        {defaultEngine && (
          <Segmented
            aria-label="New chats start on"
            value={defaultEngine}
            onChange={(next) => {
              const before = defaultEngine;
              setDefaultEngine(next);
              api.setDefaultEngine(next).catch((err: Error) => {
                setDefaultEngine(before);
                toast.error(err.message);
              });
            }}
            options={[
              { value: "pi", label: "Kestrel" },
              { value: "claude-code", label: "Claude Code" },
            ]}
          />
        )}
      </div>
    </CardShell>
  );
}

export function ProvidersSection() {
  const view = useProviders((s) => s.view);
  const loadError = useProviders((s) => s.error);
  const load = useProviders((s) => s.load);
  const polling = signingIn(view);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => void load(), 1000);
    return () => clearInterval(timer);
  }, [polling, load]);

  return (
    <SettingSection
      id="providers"
      icon={<Icon name="plug" />}
      title="Providers"
      description="Connect plans and keys you already pay for. Their models show up in Settings → Models, ready for any tier."
      separateCards
    >
      {loadError && !view && <p className="px-1 font-sans text-note text-fault-ink">Could not load providers: {loadError}</p>}
      {view?.providers.map((p) =>
        p.kind === "pi" ? <PiProviderCard key={p.id} card={p} localTiers={view.localTiers.length} /> : <ClaudeCodeCard key={p.id} label={p.label} />,
      )}
    </SettingSection>
  );
}
