import { useApp } from "../../store/app.js";
import { cn } from "../../lib/utils.js";
import { Icon } from "../ui/icon.js";
import { AppearanceSection } from "./appearance-section.js";
import { ModelsSection } from "./models-section.js";
import { ProvidersSection } from "./providers-section.js";
import { ClaudeSection, NotificationsSection, ShortcutsSection } from "./other-sections.js";

const NAV = [
  { id: "appearance", label: "Appearance", icon: "palette" },
  { id: "notifications", label: "Notifications", icon: "bell" },
  { id: "models", label: "Models", icon: "cpu" },
  { id: "providers", label: "Providers", icon: "plug" },
  { id: "claude", label: "Claude", icon: "square-terminal" },
  { id: "shortcuts", label: "Shortcuts", icon: "keyboard" },
] as const;

type SectionId = (typeof NAV)[number]["id"];

function SettingsNav({ active }: { active: SectionId }) {
  return (
    <nav aria-label="Settings sections" className="flex gap-0.5 overflow-x-auto lg:flex-col lg:overflow-visible">
      <div className="contents lg:flex lg:flex-col lg:gap-0.5">
        <div className="hidden items-center justify-between gap-2 px-2.5 pb-1.5 pt-0 lg:flex">
          <span className="text-note font-medium text-muted-foreground">Personal</span>
        </div>
        {NAV.map((n) => {
          const on = n.id === active;
          return (
            <button
              key={n.id}
              type="button"
              aria-current={on ? "page" : undefined}
              onClick={() => useApp.getState().setView({ kind: "settings", section: n.id })}
              className={cn(
                "group relative flex h-9 flex-none items-center gap-2.5 rounded-keycap px-2.5 text-body outline-none transition-colors duration-150 focus-visible:ring-4 focus-visible:ring-ring/30",
                on ? "font-medium text-foreground" : "k-hover-row",
              )}
            >
              {on && <span className="k-plate-soft absolute inset-0 rounded-keycap" />}
              <Icon
                name={n.icon}
                className={cn("relative size-4 shrink-0 transition-colors duration-150", on ? "text-foreground" : "text-muted-foreground group-hover:text-foreground/80")}
              />
              <span className="relative whitespace-nowrap">{n.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

export function SettingsPage({ section }: { section?: string }) {
  const active: SectionId = NAV.some((n) => n.id === section) ? (section as SectionId) : "appearance";
  return (
    <div className="mx-auto flex h-full w-full max-w-[1400px] flex-col">
      <header className="flex min-w-0 shrink-0 flex-col gap-1.5 px-5 pt-6 pb-5 sm:px-8">
        <h1 className="k-display truncate text-foreground">Settings</h1>
        <p className="text-lead text-muted-foreground">How Kestrel looks and sounds, the models it runs on, and the accounts it connects to.</p>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-6 lg:flex-row lg:gap-0">
        <div className="hide-scrollbar shrink-0 px-4 sm:px-8 lg:w-[246px] lg:overflow-y-auto lg:pr-1 lg:pb-7 lg:pl-[22px]">
          <SettingsNav active={active} />
        </div>
        <div data-settings-scroll key={active} className="hide-scrollbar min-h-0 flex-1 overflow-y-auto px-5 pb-7 sm:px-8 lg:pl-5">
          <div className="flex min-w-0 max-w-[1120px] animate-fade-in flex-col gap-5">
            {active === "appearance" && <AppearanceSection />}
            {active === "notifications" && <NotificationsSection />}
            {active === "models" && <ModelsSection />}
            {active === "providers" && <ProvidersSection />}
            {active === "claude" && <ClaudeSection />}
            {active === "shortcuts" && <ShortcutsSection />}
          </div>
        </div>
      </div>
    </div>
  );
}
