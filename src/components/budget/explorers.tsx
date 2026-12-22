import { useEffect, useId } from "react";
import type { Explorer } from "../../../shared/swarm.js";
import { cn } from "../../lib/utils.js";
import { useModels } from "../../store/models.js";
import { Combobox } from "../settings/combobox.js";
import { Button } from "../ui/button.js";
import { INPUT } from "../ui/field.js";
import { Icon } from "../ui/icon.js";

export const MAX_EXPLORERS = 4;

/** One extra explore model as typed: `provider/model`, and its price in USD per million tokens. */
export interface ExplorerForm {
  name: string;
  input: string;
  output: string;
}

export const explorerForms = (list: Explorer[]): ExplorerForm[] => list.map((e) => ({ name: `${e.provider}/${e.model}`, input: String(e.inputPerMTok), output: String(e.outputPerMTok) }));

/** A provider's name has no slash, and a model's can. */
export function explorersOf(forms: ExplorerForm[]): Explorer[] {
  return forms.map((f) => {
    const name = f.name.trim();
    const cut = name.indexOf("/");
    return { provider: name.slice(0, cut), model: name.slice(cut + 1), inputPerMTok: Number(f.input), outputPerMTok: Number(f.output) };
  });
}

/** What is wrong with the list, or null. */
export function explorerProblem(forms: ExplorerForm[]): string | null {
  const price = (v: string) => v.trim() !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 10_000;
  for (const f of forms) {
    if (!/^[^/\s]+\/\S+$/.test(f.name.trim())) return "Each extra model needs a name like provider/model. Pick one from the list.";
    if (!price(f.input) || !price(f.output)) return `${f.name.trim()} needs both prices, in USD per million tokens. Use 0 for a model you run yourself.`;
  }
  return new Set(forms.map((f) => f.name.trim())).size < forms.length ? "The same model is listed twice." : null;
}

/** The models that explore beside the explore tier's own. */
export function Explorers({ value, onChange, disabled, error }: { value: ExplorerForm[]; onChange: (next: ExplorerForm[]) => void; disabled: boolean; error?: string | null }) {
  const choices = useModels((s) => s.view?.choices);
  const load = useModels((s) => s.load);
  const id = useId();
  useEffect(() => void load(), [load]);
  const listed = (choices ?? []).flatMap((c) => c.models.map((m) => ({ name: `${c.name}/${m.id}`, label: m.name !== m.id ? m.name : undefined, group: c.label, price: m.price })));
  const edit = (i: number, patch: Partial<ExplorerForm>) => onChange(value.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  function rename(i: number, name: string) {
    const price = listed.find((m) => m.name === name)?.price;
    edit(i, { name, ...(price ? { input: String(price.inputPerMTok), output: String(price.outputPerMTok) } : {}) });
  }
  return (
    <fieldset className="flex flex-col gap-3" data-explorers>
      <legend className="text-body font-medium text-foreground">Extra explore models</legend>
      <p className="k-meta max-w-[72ch] leading-5">
        A wave's workers are spread over the explore tier's model and these, so they do not all think alike. The files a worker starts from are sent to its model. Adding models does not always help, so compare runs with and without them.
      </p>
      {value.map((f, i) => (
        <div key={i} data-explorer-row className="grid grid-cols-[1fr_6rem_6rem_auto] items-end gap-3">
          <div className="min-w-0">
            <label htmlFor={`${id}-${i}`} className="mb-1 block text-note text-muted-foreground">Model</label>
            <Combobox id={`${id}-${i}`} value={f.name} onChange={(name) => rename(i, name)} options={listed.map((m) => ({ value: m.name, label: m.label, group: m.group }))} className={cn(INPUT, "k-num")} />
          </div>
          {(["input", "output"] as const).map((key) => (
            <label key={key} className="block">
              <span className="mb-1 block text-note text-muted-foreground">{key === "input" ? "Input $/M" : "Output $/M"}</span>
              <input aria-label={`${key === "input" ? "Input" : "Output"} price of extra model ${i + 1}`} inputMode="decimal" value={f[key]} disabled={disabled} onChange={(e) => edit(i, { [key]: e.target.value })} className={cn(INPUT, "k-num")} />
            </label>
          ))}
          <Button type="button" variant="ghost" size="sm" disabled={disabled} aria-label={`Remove ${f.name || "this model"}`} onClick={() => onChange(value.filter((_, j) => j !== i))}>
            <Icon name="x" />
          </Button>
        </div>
      ))}
      {error && <span role="alert" className="text-note leading-5 text-fault-ink">{error}</span>}
      <div>
        <Button type="button" variant="soft" size="sm" disabled={disabled || value.length >= MAX_EXPLORERS} onClick={() => onChange([...value, { name: "", input: "", output: "" }])}>
          Add a model
        </Button>
      </div>
    </fieldset>
  );
}
