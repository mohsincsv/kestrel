import { useEffect, useMemo, useState } from "react";
import type { FrontierState, ArtifactRef } from "../../../shared/swarm.js";
import { type ArtifactView, swarmApi } from "../../lib/swarm-api.js";
import { cn } from "../../lib/utils.js";
import { epochLabel, fmtScore } from "../../../shared/swarm-format.js";
import { Icon } from "../ui/icon.js";
import { Loading, Notice } from "../ui/page.js";

interface Entry {
  id: string;
  label: string;
  detail: string;
  head?: boolean;
}

function entriesOf(seed: ArtifactRef, frontier: FrontierState | null): Entry[] {
  const out: Entry[] = [];
  const seen = new Set<string>();
  const add = (e: Entry) => {
    if (seen.has(e.id)) return;
    seen.add(e.id);
    out.push(e);
  };
  if (frontier) add({ id: frontier.head.artifact.id, label: `Head ${epochLabel(frontier.head.epoch)}`, detail: `score ${fmtScore(frontier.head.score)}`, head: true });
  for (const island of frontier?.islands ?? []) {
    for (const elite of island.elites) {
      const isSeed = elite.artifact.id === seed.id;
      add({ id: elite.artifact.id, label: isSeed ? "Seed" : `Island ${island.index + 1}, ${epochLabel(elite.epoch)}`, detail: `${isSeed ? "starting point" : "elite"}, score ${fmtScore(elite.score)}` });
    }
  }
  add({ id: seed.id, label: "Seed", detail: `${seed.fileCount} ${seed.fileCount === 1 ? "file" : "files"}` });
  return out;
}

const kb = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);

export function ArtifactBrowser({ programId, seed, frontier, className }: { programId: string; seed: ArtifactRef; frontier: FrontierState | null; className?: string }) {
  const entries = useMemo(() => entriesOf(seed, frontier), [seed, frontier]);
  const [artifactId, setArtifactId] = useState<string | null>(null);
  const [view, setView] = useState<ArtifactView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [path, setPath] = useState<string | null>(null);
  const chosen = artifactId && entries.some((e) => e.id === artifactId) ? artifactId : (entries[0]?.id ?? null);

  useEffect(() => {
    if (!chosen) return;
    let live = true;
    setView(null);
    setError(null);
    swarmApi.artifact(programId, chosen).then(
      (v) => {
        if (!live) return;
        setView(v);
        setPath((v.files.find((f) => !/readme/i.test(f.path)) ?? v.files[0])?.path ?? null);
      },
      (err: unknown) => live && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      live = false;
    };
  }, [programId, chosen]);

  const file = view?.files.find((f) => f.path === path) ?? null;
  return (
    <div className={cn("grid min-h-[280px] gap-3 @min-[48rem]:grid-cols-[220px_1fr]", className)} data-artifact-browser={programId}>
      <div className="flex flex-col gap-0.5" role="listbox" aria-label="Artifacts">
        {entries.map((e) => (
          <button
            key={e.id}
            type="button"
            role="option"
            aria-selected={e.id === chosen}
            onClick={() => setArtifactId(e.id)}
            className={cn("flex min-w-0 flex-col rounded-keycap px-2.5 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40", e.id === chosen ? "k-plate-soft" : "k-hover-row")}
          >
            <span className="flex items-center gap-1.5 text-body font-medium text-foreground">
              {e.head && <span className="size-1.5 rounded-full bg-frontier" />}
              <span className="truncate">{e.label}</span>
            </span>
            <span className="k-meta k-num truncate">{e.detail} · {e.id.slice(0, 8)}</span>
          </button>
        ))}
      </div>
      <div className="min-w-0">
        {error ? (
          <Notice>This artifact could not be read: {error}. Pick another one, or reload.</Notice>
        ) : !view ? (
          <Loading>Reading the files…</Loading>
        ) : view.files.length === 0 ? (
          <p className="k-meta p-4">This artifact has no files.</p>
        ) : (
          <div className="k-hairline flex min-w-0 flex-col overflow-hidden rounded-plate">
            <div className="scrollbar-hide flex gap-0.5 overflow-x-auto border-b border-(--hairline) p-1.5" role="tablist" aria-label="Files">
              {view.files.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  role="tab"
                  aria-selected={f.path === path}
                  onClick={() => setPath(f.path)}
                  className={cn("flex shrink-0 items-center gap-1.5 rounded-keycap px-2 py-1 font-mono text-note outline-none focus-visible:ring-2 focus-visible:ring-ring/40", f.path === path ? "k-plate-soft text-foreground" : "k-hover-row")}
                >
                  <Icon name="file-text" className="size-3.5" />
                  {f.path}
                </button>
              ))}
            </div>
            {file && (
              <div data-artifact-file={file.path} className="min-w-0">
                <div className="k-meta k-num flex items-center justify-between px-3 py-1.5">
                  <span>{kb(file.bytes)}, read only</span>
                  {file.truncated && <span>Showing the first 256 KB</span>}
                </div>
                {file.binary ? (
                  <p className="k-meta px-3 pb-4">This is a binary file, so Kestrel does not show it.</p>
                ) : (
                  <pre className="k-recess-soft max-h-[420px] overflow-auto px-3 py-2 font-mono text-note leading-5 text-foreground/90">{file.text}</pre>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
