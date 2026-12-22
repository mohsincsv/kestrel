import { type FormEvent, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { ProgramSpec, RunSettings } from "../../../shared/swarm.js";
import { swarmApi } from "../../lib/swarm-api.js";
import { useApp } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { fmtUsd } from "../../../shared/swarm-format.js";
import { Button } from "../ui/button.js";
import { Field, INPUT } from "../ui/field.js";
import { Dialog, DialogContent } from "../ui/primitives.js";

const WAVES: [number, number] = [1, 500];
const WAVE_SIZE: [number, number] = [1, 64];

export interface RunForm {
  waves: string;
  waveSize: string;
  capUsd: string;
}

export interface RunFormProblems {
  waves?: string;
  waveSize?: string;
  capUsd?: string;
}

const whole = (text: string) => (/^\d+$/.test(text.trim()) ? Number(text) : NaN);

export function runFormProblems(form: RunForm, ceilingUsd: number | null): RunFormProblems {
  const out: RunFormProblems = {};
  const waves = whole(form.waves);
  if (!(waves >= WAVES[0] && waves <= WAVES[1])) out.waves = `Waves must be a whole number from ${WAVES[0]} to ${WAVES[1]}.`;
  const size = whole(form.waveSize);
  if (!(size >= WAVE_SIZE[0] && size <= WAVE_SIZE[1])) out.waveSize = `Wave size must be a whole number from ${WAVE_SIZE[0]} to ${WAVE_SIZE[1]}.`;
  const cap = Number(form.capUsd);
  if (!form.capUsd.trim() || !Number.isFinite(cap) || cap <= 0) out.capUsd = "The cap must be an amount in USD above 0.";
  else if (ceilingUsd !== null && cap > ceilingUsd) out.capUsd = `The per-run cap in Models and budget is ${fmtUsd(ceilingUsd)}, so a run cannot be given more. Raise that cap first.`;
  return out;
}

export function StartRunDialog({ programId, spec, open, onOpenChange }: { programId: string; spec: ProgramSpec | null; open: boolean; onOpenChange: (open: boolean) => void }) {
  const cascade = useSwarm((s) => s.cascade);
  const refreshCascade = useSwarm((s) => s.refreshCascade);
  const ceiling = cascade?.config.perRunCapUsd ?? null;
  const [form, setForm] = useState<RunForm>({ waves: "", waveSize: "", capUsd: "" });
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const problems = runFormProblems(form, ceiling);

  useEffect(() => {
    if (!open) return;
    void refreshCascade();
    setTouched(false);
    setRefusal(null);
  }, [open, refreshCascade]);

  // The form starts from the program's defaults once per opening; a refresh of the spec or the caps must not overwrite what the owner typed.
  const seeded = useRef(false);
  useEffect(() => {
    if (!open) seeded.current = false;
    else if (!seeded.current && spec && cascade) {
      seeded.current = true;
      const d = spec.run as Partial<RunSettings>;
      setForm({ waves: String(d.waves ?? 6), waveSize: String(d.waveSize ?? 4), capUsd: String(Math.min(d.runCapUsd ?? Infinity, cascade.config.perRunCapUsd)) });
    }
  }, [open, spec, cascade]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (Object.keys(problems).length || busy) return;
    setBusy(true);
    setRefusal(null);
    try {
      const wsId = useApp.getState().activeWorkspaceId ?? undefined;
      const { run } = await swarmApi.startRun(programId, { waves: Number(form.waves), waveSize: Number(form.waveSize), runCapUsd: Number(form.capUsd) }, wsId);
      await useSwarm.getState().refreshAll();
      toast.success(`Run ${run.id} started`);
      onOpenChange(false);
      useApp.getState().openView({ kind: "swarm-run", runId: run.id });
    } catch (err) {
      setRefusal(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const set = (key: keyof RunForm) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [key]: e.target.value });
  const shown = touched ? problems : {};
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Start a run" description="Each wave sends a batch of workers at the frontier. Only a verified improvement moves it.">
        <form className="space-y-4" onSubmit={(e) => void submit(e)}>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Waves" hint="How many batches to run." error={shown.waves}>
              <input aria-label="Waves" inputMode="numeric" value={form.waves} onChange={set("waves")} disabled={busy} className={`${INPUT} k-num`} />
            </Field>
            <Field label="Wave size" hint="Workers per wave." error={shown.waveSize}>
              <input aria-label="Wave size" inputMode="numeric" value={form.waveSize} onChange={set("waveSize")} disabled={busy} className={`${INPUT} k-num`} />
            </Field>
          </div>
          <Field label="Spend cap for this run (USD)" hint={ceiling === null ? "Reading the per-run cap…" : `At most ${fmtUsd(ceiling)}, the per-run cap in Models and budget.`} error={shown.capUsd}>
            <input aria-label="Run cap in USD" inputMode="decimal" value={form.capUsd} onChange={set("capUsd")} disabled={busy} className={`${INPUT} k-num`} />
          </Field>
          {refusal && (
            <p role="alert" className="k-tone-bad rounded-keycap border px-3 py-2 text-body leading-5">
              {refusal}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy || !cascade}>
              {busy ? "Starting…" : "Start run"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
