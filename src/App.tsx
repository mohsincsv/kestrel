import { MotionConfig } from "motion/react";
import { useEffect, useState } from "react";
import { Toaster } from "sonner";
import { readAppearance } from "./lib/appearance.js";
import { useApp, viewTabKey } from "./store/app.js";
import { useSwarmMonitorHost } from "./components/swarm/swarm-monitor.js";
import { FolderPicker, QuickOpen } from "./components/shell/overlays.js";
import { WorkspaceShell } from "./components/shell/workspace-shell.js";
import { Icon } from "./components/ui/icon.js";
import { isMac, TooltipProvider } from "./components/ui/primitives.js";

// The provider tree and the keyboard shortcuts.

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.repeat) return;
      const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!mod) return;
      const st = useApp.getState();
      const k = e.key.toLowerCase();
      const v = st.view;
      const run = (fn: () => void) => {
        e.preventDefault();
        fn();
      };
      if (k === "k" || k === "p") run(() => st.setPaletteOpen(!st.paletteOpen));
      else if (k === "n" || (k === "t" && !e.shiftKey)) run(() => void st.newChat());
      else if (k === "b") run(() => window.dispatchEvent(new Event("kestrel:toggle-sidebar")));
      else if (k === ",") run(() => st.setView({ kind: "settings" }));
      else if (k === "." && v.kind === "chat") run(() => void st.abort(v.chatId));
      else if (k === "w" && viewTabKey(v)) run(() => st.closeTab(viewTabKey(v) as string));
      else if (/^[1-9]$/.test(k) && st.activeWorkspaceId) {
        const ids = st.tabs[st.activeWorkspaceId] ?? [];
        const id = ids[Number(k) - 1];
        if (id) run(() => st.openTab(id));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

function useMotionPref(): "always" | "never" | "user" {
  const [m, setM] = useState(() => readAppearance().motion);
  useEffect(() => {
    const on = () => setM(readAppearance().motion);
    window.addEventListener("kestrel:appearance-applied", on);
    return () => window.removeEventListener("kestrel:appearance-applied", on);
  }, []);
  return m === "reduced" ? "always" : m === "full" ? "never" : "user";
}

export function App() {
  const ready = useApp((s) => s.ready);
  const init = useApp((s) => s.init);
  const [error, setError] = useState<string | null>(null);
  useShortcuts();
  useSwarmMonitorHost();
  const reducedMotion = useMotionPref();

  useEffect(() => {
    init().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [init]);

  return (
    <MotionConfig reducedMotion={reducedMotion}>
      <TooltipProvider delayDuration={400} skipDelayDuration={250}>
        {error ? (
          <div className="flex h-dvh items-center justify-center bg-background p-6">
            <div className="k-hairline flex max-w-md flex-col items-center gap-3 rounded-overlay px-6 py-8 text-center">
              <Icon name="circle-alert" className="size-6 text-fault-ink" />
              <p className="k-heading text-foreground">Kestrel can't reach its server</p>
              <p className="text-body leading-6 text-muted-foreground">{error}. Start it with pnpm dev, then reload.</p>
            </div>
          </div>
        ) : !ready ? (
          <div className="flex h-dvh items-center justify-center bg-background">
            <div role="status" aria-live="polite" className="flex animate-appear flex-col items-center gap-4">
              <Icon name="loader-2" size={28} className="animate-spin text-muted-foreground" />
              <p className="text-body text-muted-foreground">Connecting to your workspace…</p>
            </div>
          </div>
        ) : (
          <WorkspaceShell />
        )}
        <QuickOpen />
        <FolderPicker />
        <Toaster
          className="toaster group"
          position="bottom-right"
          style={
            {
              "--normal-bg": "var(--popover)",
              "--normal-border": "var(--border)",
              "--normal-text": "var(--popover-foreground)",
              "--border-radius": "var(--radius-plate)",
              "--width": "320px",
            } as React.CSSProperties
          }
          icons={{
            success: <Icon name="check-circle" className="size-4 shrink-0 text-verifier-ink" />,
            info: <Icon name="info" className="size-4 shrink-0 text-muted-foreground" />,
            warning: <Icon name="alert-triangle" className="size-4 shrink-0 text-frontier-ink" />,
            error: <Icon name="circle-x" className="size-4 shrink-0 text-destructive" />,
            loading: <Icon name="loader-2" className="size-4 shrink-0 animate-spin text-muted-foreground" />,
          }}
          toastOptions={{
            classNames: {
              toast:
                "group toast group-[.toaster]:k-overlay group-[.toaster]:gap-2.5! group-[.toaster]:rounded-plate group-[.toaster]:px-3.5! group-[.toaster]:py-3! group-[.toaster]:shadow-elev-3! group-[.toaster]:font-sans group-[.toaster]:text-body group-[.toaster]:text-popover-foreground",
              title: "group-[.toast]:font-medium",
              description: "group-[.toast]:text-note group-[.toast]:text-muted-foreground",
            },
          }}
        />
      </TooltipProvider>
    </MotionConfig>
  );
}
