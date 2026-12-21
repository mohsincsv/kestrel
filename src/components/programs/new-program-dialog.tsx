import { type FormEvent, useEffect, useState } from "react";
import { toast } from "sonner";
import { swarmApi } from "../../lib/swarm-api.js";
import { useApp } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { Button } from "../ui/button.js";
import { Field, INPUT } from "../ui/field.js";
import { Icon } from "../ui/icon.js";
import { Dialog, DialogContent } from "../ui/primitives.js";

type Example = { id: string; name: string; objective: string; path: string };

export function pathProblem(path: string): string | null {
  const p = path.trim();
  if (!p) return "Paste the full path of the program folder.";
  if (!p.startsWith("/")) return "Use the full path, starting with /. Kestrel cannot resolve a relative path.";
  return null;
}

export function useExamples(): { examples: Example[]; failed: boolean } {
  const [state, setState] = useState<{ examples: Example[]; failed: boolean }>({ examples: [], failed: false });
  useEffect(() => {
    let live = true;
    swarmApi.examples().then(
      (r) => live && setState({ examples: r.examples, failed: false }),
      () => live && setState({ examples: [], failed: true }),
    );
    return () => {
      live = false;
    };
  }, []);
  return state;
}

export async function createProgram(path: string): Promise<boolean> {
  try {
    const { program } = await swarmApi.createProgram(path.trim());
    await useSwarm.getState().refreshAll();
    useApp.getState().openView({ kind: "program", programId: program.id });
    toast.success(`${program.name} is ready`, { description: "Start a run when you want the swarm to work on it." });
    return true;
  } catch (err) {
    toast.error("Program not created", { description: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

export function NewProgramDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { examples } = useExamples();
  const [path, setPath] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const problem = pathProblem(path);

  useEffect(() => {
    if (open) {
      setPath("");
      setTouched(false);
    }
  }, [open]);

  async function submit(e: FormEvent, chosen = path) {
    e.preventDefault();
    setTouched(true);
    if (pathProblem(chosen) || busy) return;
    setBusy(true);
    if (await createProgram(chosen)) onOpenChange(false);
    setBusy(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="New program" description="A program is a folder with program.json, a seed/ folder to start from and a verifier/ folder the workers never see.">
        <form className="space-y-4" onSubmit={(e) => void submit(e)}>
          <Field label="Program folder" hint="Kestrel copies the folder, so the original stays as you left it." error={touched ? problem : null}>
            <input autoFocus aria-label="Program folder path" value={path} onChange={(e) => setPath(e.target.value)} placeholder="/Users/you/programs/my-program" disabled={busy} spellCheck={false} className={`${INPUT} font-mono text-note`} />
          </Field>
          {examples.length > 0 && (
            <div>
              <span className="k-kicker mb-1.5 block">Or start from an example</span>
              <div className="flex flex-col gap-1.5">
                {examples.map((ex) => (
                  <button
                    key={ex.id}
                    type="button"
                    disabled={busy}
                    onClick={(e) => void submit(e, ex.path)}
                    className="k-plate-soft flex items-start gap-3 rounded-plate px-3 py-2.5 text-left outline-none transition-colors hover:bg-foreground/[0.03] focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
                  >
                    <Icon name="flask-conical" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0">
                      <span className="block text-body font-medium text-foreground">{ex.name}</span>
                      <span className="k-meta line-clamp-2 block">{ex.objective}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? "Creating…" : "Create program"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
