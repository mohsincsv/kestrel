import { useEffect, useId, useState, type CSSProperties, type KeyboardEvent } from "react";
import { cn } from "../../lib/utils.js";
import {
  editModeStyle,
  resetAppearance,
  runtime,
  setSeparateModes,
  useAppearance,
  writeAppearance,
  type AppearanceMode,
  type ThemePref,
} from "../../lib/appearance.js";
import type { FontChoice, Preset, PresetColors } from "../../lib/appearance-runtime.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger, Segmented, Switch } from "../ui/primitives.js";
import { SettingGroup, SettingRow, SettingSection } from "./setting-primitives.js";

const CHEVRON = <Icon name="chevron-down" weight="bold" className="size-3.5 opacity-50" />;
const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

function Swatch({ colors, className }: { colors: PresetColors; className?: string }) {
  return (
    <span
      className={cn("relative size-6 shrink-0 overflow-hidden rounded-chip border border-(--hairline-strong)", className)}
      style={{ background: colors.background }}
    >
      <span className="absolute bottom-[3px] left-[3px] size-2.5 rounded-full" style={{ background: colors.accent }} />
      <span className="absolute right-[3px] top-[3px] h-[3px] w-2.5 rounded-full opacity-70" style={{ background: colors.foreground }} />
    </span>
  );
}

/** Mini UI mock for the Mode tiles. */
function Mock({ c }: { c: PresetColors }) {
  const mix = (pct: number) => `color-mix(in oklab, ${c.foreground} ${pct}%, ${c.background})`;
  return (
    <div className="absolute inset-0 flex gap-[3px] p-[3px]" style={{ background: c.background }}>
      <div className="flex w-[26%] flex-col gap-[3px] rounded-chip p-[3px]" style={{ background: mix(7) }}>
        <span className="h-[3px] w-full rounded-full" style={{ background: c.accent }} />
        <span className="h-[3px] w-3/4 rounded-full" style={{ background: mix(25) }} />
        <span className="h-[3px] w-2/3 rounded-full" style={{ background: mix(25) }} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col justify-between py-[2px]">
        <div className="flex flex-col gap-[3px]">
          <span className="h-[3px] w-4/5 rounded-full" style={{ background: c.accent }} />
          <span className="h-[3px] w-3/5 rounded-full" style={{ background: mix(30) }} />
        </div>
        <span className="h-[9px] w-full rounded-full border" style={{ borderColor: mix(22), background: mix(5) }} />
      </div>
    </div>
  );
}

function ModeTiles({
  selected,
  light,
  dark,
  onPick,
}: {
  selected: ThemePref;
  light: PresetColors;
  dark: PresetColors;
  onPick: (v: ThemePref) => void;
}) {
  const items: Array<{ v: ThemePref; label: string }> = [
    { v: "system", label: "System" },
    { v: "light", label: "Light" },
    { v: "dark", label: "Dark" },
  ];
  return (
    <div role="radiogroup" aria-label="Mode" className="flex gap-2.5">
      {items.map(({ v, label }) => {
        const on = selected === v;
        return (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onPick(v)}
            className="group flex flex-col items-center gap-1.5 outline-none"
          >
            <span
              className={cn(
                "relative block h-[58px] w-[86px] overflow-hidden rounded-plate border p-[3px] transition-[transform,border-color,box-shadow] duration-150 ease-out-soft group-focus-visible:ring-4 group-focus-visible:ring-ring/30",
                "group-hover:-translate-y-px group-active:translate-y-px",
                on
                  ? "border-primary shadow-[0_0_0_3px_color-mix(in_oklab,var(--theme-accent)_18%,transparent)]"
                  : "border-(--hairline-strong) shadow-[0_1px_2px_0_var(--hairline-drop)] group-hover:border-border",
              )}
            >
              <span className="relative block size-full overflow-hidden rounded-keycap">
                {v === "system" ? (
                  <>
                    <span className="absolute inset-0 block">
                      <Mock c={light} />
                    </span>
                    <span className="absolute inset-0 block" style={{ clipPath: "inset(0 0 0 50%)" }}>
                      <Mock c={dark} />
                    </span>
                  </>
                ) : (
                  <Mock c={v === "light" ? light : dark} />
                )}
              </span>
            </span>
            <span className={cn("text-note", on ? "font-medium text-foreground" : "text-muted-foreground")}>{label}</span>
          </button>
        );
      })}
    </div>
  );
}

function ColorField({
  label,
  value,
  custom,
  onCommit,
  onReset,
}: {
  label: string;
  value: string;
  custom: boolean;
  onCommit: (hex: string) => void;
  onReset: () => void;
}) {
  const [text, setText] = useState(value.toUpperCase());
  useEffect(() => setText(value.toUpperCase()), [value]);
  const expand = (s: string) => (s.length === 4 ? `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}` : s);
  const commit = () => {
    let t = text.trim();
    if (t && !t.startsWith("#")) t = `#${t}`;
    if (HEX.test(t)) {
      if (t.toLowerCase() !== value.toLowerCase()) onCommit(t.toLowerCase());
      else setText(value.toUpperCase());
    } else setText(value.toUpperCase());
  };
  return (
    <div className="flex items-center gap-2">
      {custom && (
        <Button variant="ghost" size="sm" aria-label={`Reset ${label.toLowerCase()} to the theme`} title="Back to the theme's" onClick={onReset} className="size-8 px-0">
          <Icon name="rotate-ccw" />
        </Button>
      )}
      <label className="k-recess-soft flex h-9 w-[160px] cursor-text items-center gap-2.5 rounded-keycap pl-1.5 pr-3 transition-[border-color] duration-150 hover:border-border focus-within:ring-4 focus-within:ring-ring/30">
        <span
          className="relative size-6 shrink-0 overflow-hidden rounded-chip border border-(--hairline-strong) shadow-[inset_0_1px_0_rgb(255_255_255/0.15)]"
          style={{ background: value }}
        >
          <input
            type="color"
            aria-label={`${label} colour`}
            value={expand(value)}
            onChange={(e) => onCommit(e.target.value.toLowerCase())}
            className="absolute inset-0 size-full cursor-pointer opacity-0"
          />
        </span>
        <input
          aria-label={`${label} hex`}
          value={text}
          spellCheck={false}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
          className="w-full bg-transparent font-mono text-note text-foreground outline-none"
        />
      </label>
    </div>
  );
}

function NumberField({ value, min, max, label, onCommit }: { value: number; min: number; max: number; label: string; onCommit: (n: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text);
    if (/^\d+$/.test(text) && Number.isInteger(n) && n >= min && n <= max) {
      if (n !== value) onCommit(n);
    } else setText(String(value));
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") (e.target as HTMLInputElement).blur();
    else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const n = Math.min(max, Math.max(min, value + (e.key === "ArrowUp" ? 1 : -1)));
      setText(String(n));
      onCommit(n);
    }
  };
  return (
    <label className="k-recess-soft flex h-9 w-[96px] cursor-text items-center rounded-keycap pr-3">
      <input
        aria-label={label}
        inputMode="numeric"
        value={text}
        onChange={(e) => setText(e.target.value.replace(/\D/g, ""))}
        onBlur={commit}
        onKeyDown={onKey}
        className="w-full min-w-0 bg-transparent px-3 text-body k-num text-foreground outline-none"
      />
      <span className="text-note text-muted-foreground">px</span>
    </label>
  );
}

function FontMenu({
  label,
  fonts,
  value,
  suffix,
  onPick,
}: {
  label: string;
  fonts: FontChoice[];
  value: string;
  suffix?: string;
  onPick: (id: string) => void;
}) {
  const cur = fonts.find((f) => f.id === value) ?? fonts[0];
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className="k-keycap flex h-9 w-[220px] items-center gap-2 rounded-keycap px-3 text-body outline-none focus-visible:ring-4 focus-visible:ring-ring/30"
        >
          <span className="min-w-0 flex-1 truncate text-left" style={{ fontFamily: cur?.stack }}>
            {cur?.label}
            {suffix ? ` · ${suffix}` : ""}
          </span>
          {CHEVRON}
        </button>
      </MenuTrigger>
      <MenuContent align="end" className="w-[220px]">
        {fonts.map((f) => (
          <MenuItem key={f.id} onSelect={() => onPick(f.id)} className="rounded-plate px-2.5 py-1.5 text-body" style={{ fontFamily: f.stack }}>
            <span className="min-w-0 flex-1 truncate">
              {f.label}
              {suffix ? ` · ${suffix}` : ""}
            </span>
            {f.id === value && <Icon name="check" weight="bold" className="size-4 text-foreground" />}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

function ThemeMenu({ preset, mode, onPick }: { preset: Preset; mode: AppearanceMode; onPick: (id: string) => void }) {
  const all = runtime().presets;
  const item = (p: Preset) => (
    <MenuItem key={p.id} onSelect={() => onPick(p.id)}>
      <Swatch colors={p[mode]} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-foreground">{p.label}</span>
      </span>
      {p.id === preset.id && <Icon name="check" weight="bold" className="size-4 text-foreground" />}
    </MenuItem>
  );
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          aria-label="Theme"
          className="k-keycap flex h-9 w-[220px] items-center gap-2.5 rounded-keycap pl-1.5 pr-3 text-body font-medium text-foreground outline-none focus-visible:ring-4 focus-visible:ring-ring/30"
        >
          <Swatch colors={preset[mode]} />
          <span className="min-w-0 flex-1 truncate text-left">{preset.label}</span>
          {CHEVRON}
        </button>
      </MenuTrigger>
      <MenuContent align="end" className="max-h-[560px] w-[340px] overflow-y-auto p-1.5">
        <MenuLabel>Kestrel</MenuLabel>
        {all.map(item)}
      </MenuContent>
    </Menu>
  );
}

function ContrastSlider({ value, onChange }: { value: number; onChange: (n: number) => void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const id = useId();
  const style: CSSProperties = {
    background: `linear-gradient(to right, var(--theme-accent) ${v}%, color-mix(in oklab, var(--theme-fg) 10%, transparent) ${v}%)`,
  };
  return (
    <div className="flex items-center gap-3">
      <input
        id={id}
        type="range"
        min={0}
        max={100}
        value={v}
        aria-label="Contrast"
        style={style}
        onChange={(e) => {
          const n = Number(e.target.value);
          setV(n);
          onChange(n);
        }}
        className="h-1.5 w-[180px] cursor-pointer appearance-none rounded-full accent-[var(--theme-accent)] [&::-webkit-slider-thumb]:size-[18px] [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border [&::-webkit-slider-thumb]:border-(--hairline-strong) [&::-webkit-slider-thumb]:bg-[linear-gradient(180deg,var(--keycap-top),var(--keycap-bottom))] [&::-webkit-slider-thumb]:shadow-(--keycap-shadow) [&::-webkit-slider-thumb]:transition-transform [&::-webkit-slider-thumb]:duration-150 [&::-webkit-slider-thumb:active]:scale-110"
      />
      <span className="w-7 text-right text-note k-num text-muted-foreground">{v}</span>
    </div>
  );
}

export function AppearanceSection() {
  const [appearance, , theme, setTheme] = useAppearance();
  const rt = runtime();
  const [editing, setEditing] = useState<AppearanceMode>(() => rt.resolveMode());

  const resolved = rt.resolveMode();
  const em: AppearanceMode = appearance.separateModes ? editing : resolved;
  const style = rt.styleFor(appearance, em);
  const colors = rt.colorsFor(style, em);
  const preset = rt.preset(style.preset);
  const lightColors = rt.colorsFor(rt.styleFor(appearance, "light"), "light");
  const darkColors = rt.colorsFor(rt.styleFor(appearance, "dark"), "dark");
    const edit = (patch: Parameters<typeof editModeStyle>[1]) => editModeStyle(em, patch);
  const colorDesc = (custom: boolean) => (custom ? "Your own colour." : `From ${preset.label}.`);
  const colorRow = (key: "accent" | "background" | "foreground", label: string) => (
    <SettingRow
      key={key}
      icon={<span className="size-4 rounded-chip border border-(--hairline-strong)" style={{ background: colors[key] }} />}
      label={label}
      description={colorDesc(style[key] !== undefined)}
    >
      <ColorField
        label={label}
        value={colors[key]}
        custom={style[key] !== undefined}
        onCommit={(hex) => edit({ [key]: hex })}
        onReset={() => edit({ [key]: undefined })}
      />
    </SettingRow>
  );

  return (
    <SettingSection
      id="appearance"
      icon={<Icon name="palette" />}
      title="Appearance"
      description="Make Kestrel yours. Changes show right away on this device."
      separateCards
      actions={
        <Button variant="ghost" size="sm" onClick={resetAppearance}>
          <Icon name="rotate-ccw" />
          Reset
        </Button>
      }
    >
      <SettingGroup>
        <SettingRow
          icon={<Icon name="sun-moon" />}
          label="Mode"
          description="Follow your system, or pick one."
        >
          <ModeTiles selected={theme} light={lightColors} dark={darkColors} onPick={setTheme} />
        </SettingRow>
      </SettingGroup>

      <SettingGroup caption="Theme and colours">
        <SettingRow icon={<Icon name="moon" />} label="Separate light and dark" controlId="separate-modes" description="Give each mode its own theme, colours and fonts.">
          <Switch id="separate-modes" aria-label="Separate light and dark" checked={appearance.separateModes} onCheckedChange={setSeparateModes} />
        </SettingRow>
        {appearance.separateModes && (
          <SettingRow icon={<Icon name="pencil" />} label="Editing" description="Choose which mode the rows below change.">
            <Segmented
              aria-label="Editing"
              value={editing}
              onChange={setEditing}
              options={[
                { value: "light", label: "Light" },
                { value: "dark", label: "Dark" },
              ]}
            />
          </SettingRow>
        )}
        <SettingRow icon={<Icon name="palette" />} label="Theme" description="Sets every colour below. Change any of them after.">
          <ThemeMenu
            preset={preset}
            mode={em}
            onPick={(id) => edit({ preset: id, accent: undefined, background: undefined, foreground: undefined })}
          />
        </SettingRow>
        {colorRow("accent", "Accent")}
        {colorRow("background", "Background")}
        {colorRow("foreground", "Text")}
      </SettingGroup>

      <SettingGroup caption="Fonts">
        <SettingRow
          icon={<span className="text-note font-medium leading-none" style={{ fontFamily: "var(--font-ui)" }}>Aa</span>}
          label="Interface font"
          description="Menus, labels and writing."
        >
          <FontMenu label="Interface font" fonts={rt.uiFonts} value={style.uiFont} onPick={(id) => edit({ uiFont: id })} />
        </SettingRow>
        <SettingRow icon={<Icon name="a-large-small" />} label="Interface size" description="The base size everything else scales from.">
          <NumberField label="Interface size" min={11} max={20} value={appearance.uiFontSize} onCommit={(n) => writeAppearance({ uiFontSize: n })} />
        </SettingRow>
        <SettingRow
          icon={<span className="text-note font-medium leading-none" style={{ fontFamily: "var(--font-code)" }}>{"{}"}</span>}
          label="Code font"
          description="Code blocks, the editor and diffs."
        >
          <FontMenu label="Code font" fonts={rt.codeFonts} value={style.codeFont} suffix="0O1lI" onPick={(id) => edit({ codeFont: id })} />
        </SettingRow>
        <SettingRow icon={<Icon name="code" />} label="Code size" description="Wherever code shows.">
          <NumberField label="Code size" min={10} max={20} value={appearance.codeFontSize} onCommit={(n) => writeAppearance({ codeFontSize: n })} />
        </SettingRow>
      </SettingGroup>

      <SettingGroup caption="Display">
        <SettingRow icon={<Icon name="contrast" />} label="Contrast" description="Edges and surfaces grow stronger as it goes up.">
          <ContrastSlider value={appearance.contrast} onChange={(n) => writeAppearance({ contrast: n })} />
        </SettingRow>
        <SettingRow icon={<Icon name="wind" />} label="Reduce motion" description="Calm animations down, or follow your system.">
          <Segmented
            aria-label="Reduce motion"
            value={appearance.motion}
            onChange={(v) => writeAppearance({ motion: v })}
            options={[
              { value: "system", label: "System" },
              { value: "reduced", label: "On" },
              { value: "full", label: "Off" },
            ]}
          />
        </SettingRow>
        <SettingRow icon={<Icon name="panel-left" />} label="Translucent sidebar" controlId="translucent-sidebar" description="Let the desktop show through the sidebar.">
          <Switch id="translucent-sidebar" aria-label="Translucent sidebar" checked={appearance.translucentSidebar} onCheckedChange={(v) => writeAppearance({ translucentSidebar: v })} />
        </SettingRow>
        <SettingRow icon={<Icon name="mouse-pointer-click" />} label="Pointer cursors" controlId="pointer-cursors" description="Show a hand over buttons and other controls.">
          <Switch id="pointer-cursors" aria-label="Pointer cursors" checked={appearance.pointerCursors} onCheckedChange={(v) => writeAppearance({ pointerCursors: v })} />
        </SettingRow>
        <SettingRow icon={<Icon name="type" />} label="Font smoothing" controlId="font-smoothing" description="Use macOS's own text smoothing.">
          <Switch id="font-smoothing" aria-label="Font smoothing" checked={appearance.fontSmoothing} onCheckedChange={(v) => writeAppearance({ fontSmoothing: v })} />
        </SettingRow>
      </SettingGroup>
    </SettingSection>
  );
}
