import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { BrowseDirEntry } from "../../../shared/types.js";
import { api } from "../../lib/api.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { Dialog, DialogContent } from "../ui/primitives.js";

// Quick open and a folder picker dialog.

type Item = { key: string; icon: string; title: string; description?: string; kind: string; run: () => void };

export function QuickOpen() {
  const open = useApp((s) => s.paletteOpen);
  const setOpen = useApp((s) => s.setPaletteOpen);
  const workspaces = useApp((s) => s.workspaces);
  const activeWs = useApp((s) => s.activeWorkspaceId);
  const chats = useApp((s) => (s.activeWorkspaceId ? s.chatList[s.activeWorkspaceId] : undefined)) ?? [];
  const programs = useSwarm((s) => s.programs);
  const runs = useSwarm((s) => s.runs);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQ("");
    setActive(0);
    const t = window.setTimeout(() => input.current?.focus(), 50);
    return () => window.clearTimeout(t);
  }, [open]);

  const items = useMemo<Item[]>(() => {
    const st = useApp.getState();
    const close = () => setOpen(false);
    const all: Item[] = [
      ...chats.map((c) => ({
        key: `c:${c.id}`,
        icon: "message-circle",
        title: c.title,
        description: c.preview,
        kind: "Chat",
        run: () => {
          close();
          void st.openChat(c.id);
        },
      })),
      ...workspaces.map((w) => ({
        key: `w:${w.id}`,
        icon: "folder",
        title: w.name,
        description: w.path,
        kind: w.id === activeWs ? "Current" : "Folder",
        run: () => {
          close();
          void st.selectWorkspace(w.id);
        },
      })),
      { key: "s:home", icon: "target", title: "Programs", description: "Each program and its frontier", kind: "Surface", run: () => (close(), st.setView({ kind: "home" })) },
      { key: "s:runs", icon: "orbit", title: "Swarm runs", description: "Live and finished runs, with the swarm graph", kind: "Surface", run: () => (close(), st.openView({ kind: "runs" })) },
      { key: "s:gates", icon: "shield-check", title: "Gates", description: "Rung ladder, promotion queue and tabu list", kind: "Surface", run: () => (close(), st.openView({ kind: "gates" })) },
      { key: "s:notebooks", icon: "book-open", title: "Notebooks", description: "Documents with Python kernels, and program artifacts", kind: "Surface", run: () => (close(), st.openView({ kind: "notebooks" })) },
      { key: "s:feed", icon: "messages-square", title: "Feed", description: "Channels, chats and the crew", kind: "Surface", run: () => (close(), st.openView({ kind: "feed" })) },
      { key: "s:budget", icon: "coins", title: "Models and budget", description: "The cascade, spend against the caps, the jail", kind: "Surface", run: () => (close(), st.openView({ kind: "budget" })) },
      { key: "p:program", icon: "plus", title: "New program", description: "Create a program from a folder", kind: "Action", run: () => (close(), st.setView({ kind: "home" }), useSwarm.getState().setCreating(true)) },
      ...(programs ?? []).map((p) => ({ key: `g:${p.id}`, icon: "target", title: p.name, description: p.objective, kind: "Program", run: () => (close(), st.openView({ kind: "program", programId: p.id })) })),
      ...(runs ?? []).slice(0, 6).map((r) => ({ key: `r:${r.id}`, icon: "orbit", title: r.id, description: r.status === "running" ? "Running" : `Stopped, ${r.promotions} promotions`, kind: "Run", run: () => (close(), st.openView({ kind: "swarm-run", runId: r.id })) })),
      { key: "p:new", icon: "message-circle-plus", title: "New chat", kind: "Action", run: () => (close(), void st.newChat()) },
      { key: "p:open", icon: "folder-open", title: "Open folder…", kind: "Action", run: () => (close(), st.setFolderPickerOpen(true)) },
      { key: "p:settings", icon: "settings", title: "Settings", kind: "Page", run: () => (close(), st.setView({ kind: "settings" })) },
      { key: "p:appearance", icon: "palette", title: "Appearance", kind: "Page", run: () => (close(), st.setView({ kind: "settings", section: "appearance" })) },
    ];
    const needle = q.trim().toLowerCase();
    if (!needle) return [...all.filter((i) => i.kind === "Surface"), ...all.filter((i) => i.kind === "Chat").slice(0, 5), ...all.filter((i) => i.kind !== "Chat" && i.kind !== "Surface" && i.kind !== "Run" && i.kind !== "Program")];
    return all.filter((i) => i.title.toLowerCase().includes(needle) || (i.description ?? "").toLowerCase().includes(needle));
  }, [q, chats, workspaces, activeWs, setOpen, programs, runs]);

  useEffect(() => {
    list.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!open) return null;
  return (
    <div
      className="window-no-drag fixed inset-0 z-50 flex animate-fade-in select-none items-start justify-center bg-black/25 p-4 pt-[14vh] backdrop-blur-[2px]"
      onClick={() => setOpen(false)}
    >
      <div className="relative flex w-full max-w-[620px] animate-rise-in flex-col overflow-hidden rounded-overlay border border-border bg-surface-1 shadow-elev-3" onClick={(e) => e.stopPropagation()}>
        <div className="relative flex items-center border-b border-border/60 px-4">
          <Icon name="search" className="h-4 w-4 shrink-0 text-foreground/40" />
          <input
            ref={input}
            type="text"
            value={q}
            placeholder="Jump to a program, run, chat or view…"
            onChange={(e) => {
              setQ(e.target.value);
              setActive(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") setOpen(false);
              else if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((a) => (items.length ? (a + 1) % items.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => (items.length ? (a - 1 + items.length) % items.length : 0));
              } else if (e.key === "Enter") items[active]?.run();
            }}
            className="h-14 w-full border-none bg-transparent px-3 font-sans text-lead text-foreground outline-none placeholder:text-foreground/40 focus:outline-none focus:ring-0"
          />
          <button
            type="button"
            aria-label="Close search"
            onClick={() => setOpen(false)}
            className="flex size-6 shrink-0 items-center justify-center rounded-keycap text-foreground/40 transition-colors duration-150 hover:bg-foreground/[0.06] hover:text-foreground"
          >
            <Icon name="x" className="h-3.5 w-3.5" />
          </button>
        </div>
        <div ref={list} className="max-h-[55vh] space-y-0.5 overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="px-2.5 py-3 text-body text-muted-foreground">Nothing matches</div>
          ) : (
            items.map((it, i) => (
              <button
                key={it.key}
                type="button"
                data-active={i === active}
                onMouseEnter={() => setActive(i)}
                onClick={it.run}
                className={cn(
                  "flex h-11 w-full items-center gap-3 rounded-plate border px-3 text-left outline-none transition-colors duration-150",
                  i === active ? "k-plate text-foreground" : "border-transparent k-hover-row",
                )}
              >
                <Icon name={it.icon} className="h-4 w-4 shrink-0 text-foreground/45" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-lead font-medium">{it.title}</span>
                  {it.description && <span className="mt-0.5 block truncate text-note text-muted-foreground">{it.description}</span>}
                </span>
                <span className="shrink-0 rounded-full bg-surface-2 px-2 py-0.5 text-micro font-medium text-muted-foreground">{it.kind}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

export function FolderPicker() {
  const open = useApp((s) => s.folderPickerOpen);
  const setOpen = useApp((s) => s.setFolderPickerOpen);
  const addWorkspace = useApp((s) => s.addWorkspace);
  const [path, setPath] = useState<string | undefined>(undefined);
  const [data, setData] = useState<{ currentPath: string; parentPath: string | null; quickRoots: Array<{ label: string; path: string }>; entries: BrowseDirEntry[] } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    api
      .browseFs(path)
      .then(setData)
      .catch((e) => toast.error("Folder unreadable", { description: e instanceof Error ? e.message : String(e) }));
  }, [open, path]);

  async function choose(p: string) {
    setBusy(true);
    try {
      await addWorkspace(p);
      setOpen(false);
    } catch (e) {
      toast.error("Folder did not open", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent title="Open a folder" description="Claude will work inside it, with its CLAUDE.md, hooks and skills." className="sm:max-w-[620px]">
        {data && (
          <div className="flex min-w-0 flex-col gap-3">
            <div className="flex flex-wrap gap-1.5">
              {data.quickRoots.map((r) => (
                <button
                  key={r.path}
                  type="button"
                  onClick={() => setPath(r.path)}
                  className={cn(
                    "inline-flex h-7 items-center rounded-full border px-2.5 text-note font-medium transition-colors duration-150",
                    data.currentPath === r.path ? "k-plate-soft text-foreground" : "border-border text-foreground/70 hover:bg-foreground/[0.04] hover:text-foreground",
                  )}
                >
                  {r.label}
                </button>
              ))}
            </div>
            <div className="k-recess-soft flex h-9 min-w-0 items-center gap-2 rounded-keycap px-2">
              <button
                type="button"
                disabled={!data.parentPath}
                onClick={() => data.parentPath && setPath(data.parentPath)}
                aria-label="Up one level"
                className="flex size-6 shrink-0 items-center justify-center rounded-keycap text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-30"
              >
                <Icon name="arrow-up" className="size-3.5" />
              </button>
              <span className="min-w-0 flex-1 truncate font-mono text-note text-foreground/80" title={data.currentPath}>
                {data.currentPath}
              </span>
            </div>
            <div className="k-hairline max-h-[42vh] min-h-[200px] divide-y divide-(--hairline) overflow-y-auto rounded-plate">
              {data.entries.length === 0 && <div className="px-4 py-6 text-center text-body text-muted-foreground">No folders here</div>}
              {data.entries.map((e) => (
                <div key={e.path} className="group flex items-center gap-3 px-3 py-2 transition-colors duration-150 hover:bg-foreground/[0.025]">
                  <button type="button" onClick={() => setPath(e.path)} className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none">
                    <Icon name="folder" className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 truncate text-body text-foreground">{e.name}</span>
                    {e.isGitRepo && <span className="shrink-0 rounded-full bg-foreground/[0.06] px-1.5 py-px text-micro font-medium text-foreground/60">git</span>}
                    {e.hasClaudeMd && <span className="shrink-0 rounded-full bg-[#d97757]/15 px-1.5 py-px text-micro font-medium text-[#c4643f]">CLAUDE.md</span>}
                  </button>
                  <Button variant="ghost" size="sm" className="h-7 opacity-0 group-hover:opacity-100" disabled={busy} onClick={() => void choose(e.path)}>
                    Open
                  </Button>
                </div>
              ))}
            </div>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={async () => {
                  try {
                    const r = await api.pickNativeFolder();
                    if (r.path) await choose(r.path);
                  } catch (e) {
                    toast.error("Folder picker failed", { description: e instanceof Error ? e.message : String(e) });
                  }
                }}
              >
                <Icon name="folder-open" />
                Use Finder…
              </Button>
              <Button disabled={busy} onClick={() => void choose(data.currentPath)}>
                Open this folder
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
