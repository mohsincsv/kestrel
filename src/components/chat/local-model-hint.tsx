import { useEffect } from "react";
import { useApp } from "../../store/app.js";
import { onLocalModelOnly, useProviders } from "../../store/providers.js";
import { Icon } from "../ui/icon.js";

// Under an empty pi chat's composer while nothing is connected and every tier is on the stock local model:
// one quiet line pointing to Settings → Providers.

export function LocalModelHint() {
  const view = useProviders((s) => s.view);
  const load = useProviders((s) => s.load);
  useEffect(() => {
    void load();
  }, [load]);
  if (!onLocalModelOnly(view)) return null;
  return (
    <p data-local-model-hint className="mt-2.5 flex animate-fade-in items-center justify-center gap-1.5 px-2 text-center font-sans text-note leading-[1.45] text-muted-foreground">
      <Icon name="cpu" className="size-3.5 shrink-0" />
      <span>
        Kestrel is on the free local model for now. Connect your ChatGPT plan or an API key in{" "}
        <button
          type="button"
          onClick={() => useApp.getState().setView({ kind: "settings", section: "providers" })}
          className="font-medium text-foreground/80 underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground/60"
        >
          Settings → Providers
        </button>{" "}
        for stronger answers.
      </span>
    </p>
  );
}
