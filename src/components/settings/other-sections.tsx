import { useEffect, useState } from "react";
import { toast } from "sonner";
import { api } from "../../lib/api.js";
import { swarmSoundsOn, playSwarmCue, setSwarmSounds } from "../../lib/swarm-sound.js";
import { SOUNDS, getAlertSound, playSound, setAlertSound, type AlertSound } from "../../lib/sound.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { swarmMonitorFloats, setSwarmMonitorFloats } from "../swarm/swarm-monitor.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { IconTile, Kbd, Switch, isMac, modKey } from "../ui/primitives.js";
import { SettingRow, SettingSection } from "./setting-primitives.js";

/* ---------------- Notifications ---------------- */

const SOUND_META: Record<string, { name: string; family: string; length: string }> = {
  "gate-pass": { name: "Gate pass", family: "Tone", length: "1 second" },
  "run-done": { name: "Run done", family: "Tone", length: "1.5 seconds" },
  "bench-open": { name: "Bench open", family: "Tone", length: "1 second" },
  "select-click": { name: "Select click", family: "Tone", length: "A quick tap" },
  "prune-tap": { name: "Prune tap", family: "Pop", length: "A quick tap" },
  "lease-tick": { name: "Lease tick", family: "Pop", length: "A quick tap" },
  "feed-note": { name: "Feed note", family: "Pop", length: "1 second" },
  "steer-bell": { name: "Steer bell", family: "Bell", length: "1 second" },
  "frontier-chime": { name: "Frontier chime", family: "Bell", length: "1.5 seconds" },
};
const SOUND_ORDER = ["gate-pass", "run-done", "bench-open", "select-click", "prune-tap", "lease-tick", "feed-note", "steer-bell", "frontier-chime"];
const LS_DESKTOP = "kestrel:desktop-alerts";

function readDesktopAlerts(): boolean {
  try {
    return localStorage.getItem(LS_DESKTOP) === "on";
  } catch {
    return false;
  }
}

function DesktopAlertsRow() {
  const [on, setOn] = useState(readDesktopAlerts);
  const persist = (v: boolean) => {
    setOn(v);
    try {
      localStorage.setItem(LS_DESKTOP, v ? "on" : "off");
    } catch {
      // ignore
    }
  };
  const toggle = async (v: boolean) => {
    if (!v) return persist(false);
    if (typeof Notification === "undefined") {
      toast.error("Desktop notifications aren't supported in this browser.");
      return persist(false);
    }
    const perm = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (perm === "granted") persist(true);
    else {
      persist(false);
      toast.error("Notifications are blocked", { description: "Allow them for this site in your browser settings." });
    }
  };
  return (
    <SettingRow
      icon={<Icon name="bell" />}
      label="Desktop alerts"
      controlId="desktop-alerts"
      description="Show a system notification when a reply finishes while Kestrel is in the background."
    >
      <Switch id="desktop-alerts" aria-label="Desktop alerts" checked={on} onCheckedChange={toggle} />
    </SettingRow>
  );
}

function SwarmMonitorRow() {
  const [on, setOn] = useState(swarmMonitorFloats);
  return (
    <SettingRow
      icon={<Icon name="waypoints" />}
      label="Swarm monitor"
      controlId="swarm-monitor-float"
      description="A floating panel with your agents' work while you're in other apps. After a reload it comes back with your first click in Kestrel."
    >
      <Switch
        id="swarm-monitor-float"
        aria-label="Swarm monitor"
        checked={on}
        onCheckedChange={(v) => {
          setSwarmMonitorFloats(v);
          setOn(v);
        }}
      />
    </SettingRow>
  );
}

function CrewSoundsRow() {
  const [on, setOn] = useState(swarmSoundsOn);
  return (
    <SettingRow
      icon={<Icon name="volume-2" />}
      label="Crew sounds"
      controlId="crew-sounds"
      description="Soft cues on the swarm graph when a specialist or task sets off, finishes or fails."
    >
      <Switch
        id="crew-sounds"
        aria-label="Crew sounds"
        checked={on}
        onCheckedChange={(v) => {
          setSwarmSounds(v);
          setOn(v);
          if (v) playSwarmCue("complete");
        }}
      />
    </SettingRow>
  );
}

export function NotificationsSection() {
  const [sel, setSel] = useState<AlertSound>(getAlertSound);
  const pick = (id: AlertSound) => {
    if (id !== "none") playSound(id as (typeof SOUNDS)[number], 0.5);
    setAlertSound(id);
    setSel(id);
  };
  return (
    <div className="flex flex-col gap-5">
      <SettingSection id="alerts" icon={<Icon name="bell" />} title="Alerts" description="How Kestrel lets you know a reply is ready." surface="hairline">
        <DesktopAlertsRow />
        <SwarmMonitorRow />
        <CrewSoundsRow />
      </SettingSection>
      <SettingSection
        id="sound"
        icon={<Icon name="volume-2" />}
        title="Sound"
        description="Plays when Claude finishes a reply. Pick one to hear it."
        surface="hairline"
      >
        <div role="radiogroup" aria-label="Notification sound" className="grid grid-cols-1 gap-1 p-1.5 @md/settings:grid-cols-2 @3xl/settings:gap-1.5">
          {[...SOUND_ORDER, "none"].map((id) => {
            const on = sel === id;
            const meta = SOUND_META[id];
            return (
              <div
                key={id}
                className={cn("group flex items-center gap-3 rounded-plate px-2.5 py-2 transition-colors duration-150", on ? "bg-foreground/[0.06]" : "hover:bg-foreground/[0.04]")}
              >
                {id === "none" ? (
                  <IconTile size="md" icon={<Icon name="bell-off" />} />
                ) : (
                  <button
                    type="button"
                    aria-label={`Preview ${meta.name}`}
                    onClick={() => playSound(id as (typeof SOUNDS)[number], 0.5)}
                    className="k-keycap flex size-8 shrink-0 items-center justify-center rounded-keycap text-foreground/75 outline-none hover:text-foreground focus-visible:ring-4 focus-visible:ring-ring/30"
                  >
                    <Icon name="play" weight="fill" className="size-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => pick(id as AlertSound)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-keycap text-left outline-none"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-sans text-body font-medium text-foreground">{id === "none" ? "None" : meta.name}</span>
                    <span className="mt-0.5 block truncate font-sans text-note text-muted-foreground">
                      {id === "none" ? "Silent" : `${meta.family} · ${meta.length}`}
                    </span>
                  </span>
                  {on && <Icon name="check" weight="bold" className="size-3.5 shrink-0 text-foreground/70" />}
                </button>
              </div>
            );
          })}
        </div>
      </SettingSection>
    </div>
  );
}

/* ---------------- Claude ---------------- */

function fmtPlan(sub: string | null, tier: string | null): string {
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const parts = [sub && cap(sub), tier && tier.replace(/^default_claude_/, "").replace(/_/g, " ")].filter(Boolean) as string[];
  return parts.length ? parts.join(" · ") : "Unknown";
}

export function ClaudeSection() {
  const auth = useApp((s) => s.auth);
  const refreshAuth = useApp((s) => s.refreshAuth);
  const [busy, setBusy] = useState(false);
  const [signing, setSigning] = useState(false);

  useEffect(() => {
    if (!auth) void refreshAuth();
  }, []);

  const refresh = async () => {
    setBusy(true);
    try {
      await refreshAuth();
    } finally {
      setBusy(false);
    }
  };
  const signIn = async () => {
    setSigning(true);
    try {
      const r = await api.launchClaudeLogin();
      toast(r.message);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Sign-in did not start");
    } finally {
      setSigning(false);
    }
  };

  const cli = auth?.installed
    ? `${auth.cliPath ?? "claude"}${auth.cliVersion ? ` · ${auth.cliVersion}` : ""}`
    : "Not found";
  const mono = (t: string) => <span className="max-w-[320px] truncate font-mono text-note text-foreground/80">{t}</span>;

  return (
    <SettingSection
      id="claude"
      icon={<Icon name="cpu" />}
      title="Claude"
      description="The Claude Code CLI Kestrel runs your chats through."
      surface="hairline"
      actions={
        <>
          <Button variant="soft" size="sm" onClick={refresh} disabled={busy}>
            <Icon name="rotate-ccw" />
            Refresh
          </Button>
          {auth?.installed && !auth.loggedIn && (
            <Button size="sm" onClick={signIn} disabled={signing}>
              Sign in with Claude
            </Button>
          )}
        </>
      }
    >
      <SettingRow icon={<Icon name="square-terminal" />} label="Claude CLI" description={auth && !auth.installed ? auth.error ?? "Install Claude Code, then press Refresh." : "The installed claude command."}>
        {mono(auth ? cli : "Checking…")}
      </SettingRow>
      <SettingRow icon={<Icon name="log-in" />} label="Signed in" description={auth?.authMethod ? `Via ${auth.authMethod}.` : "Uses your own Claude login."}>
        <span className={cn("text-body font-medium", auth?.loggedIn ? "text-foreground" : "text-muted-foreground")}>{auth ? (auth.loggedIn ? "Yes" : "No") : "…"}</span>
      </SettingRow>
      <SettingRow icon={<Icon name="user-round" />} label="Account" description={auth?.orgName ?? undefined}>
        <span className="text-body text-foreground/80">{auth?.email ?? "Signed out"}</span>
      </SettingRow>
      <SettingRow icon={<Icon name="sparkles" />} label="Plan">
        <span className="text-body text-foreground/80">{auth?.loggedIn ? fmtPlan(auth.subscriptionType, auth.planTier) : "None"}</span>
      </SettingRow>
      <SettingRow icon={<Icon name="clock-3" />} label="Login expires">
        <span className="text-body text-foreground/80">{auth?.loginExpiresAt ? new Date(auth.loginExpiresAt).toLocaleString() : "Not available"}</span>
      </SettingRow>
      <div className="px-4 py-3 font-sans text-note text-muted-foreground">
        Chats run through your installed claude CLI with your own login, CLAUDE.md, hooks, skills and MCP servers. Kestrel never sees your tokens.
      </div>
    </SettingSection>
  );
}

/* ---------------- Shortcuts ---------------- */

function keysOf(s: string): string[] {
  return isMac ? [s.slice(0, 1), s.slice(1)] : s.split("+");
}

export function ShortcutsSection() {
  const rows: Array<{ label: string; keys: string[] }> = [
    { label: "New chat", keys: keysOf(modKey("N")) },
    { label: "Search", keys: keysOf(modKey("K")) },
    { label: "Toggle sidebar", keys: keysOf(modKey("B")) },
    { label: "Settings", keys: keysOf(modKey(",")) },
    { label: "Stop run", keys: keysOf(modKey(".")) },
    { label: "Close tab", keys: keysOf(modKey("W")) },
    { label: "Send", keys: ["⏎"] },
    { label: "New line", keys: ["⇧", "⏎"] },
    { label: "Recall last message", keys: ["↑"] },
  ];
  return (
    <SettingSection id="shortcuts" icon={<Icon name="keyboard" />} title="Shortcuts" description="Keyboard shortcuts in Kestrel." surface="hairline">
      {rows.map((r) => (
        <div key={r.label} className="flex min-w-0 items-center justify-between gap-3 px-4 py-3">
          <span className="font-sans text-body font-medium text-foreground">{r.label}</span>
          <span className="flex items-center gap-1">
            {r.keys.map((k, i) => (
              <Kbd key={i}>{k}</Kbd>
            ))}
          </span>
        </div>
      ))}
    </SettingSection>
  );
}
