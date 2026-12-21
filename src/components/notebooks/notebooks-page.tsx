import { useState } from "react";
import { toast } from "sonner";
import { cn, relativeTime } from "../../lib/utils.js";
import { useActiveWorkspace, useApp } from "../../store/app.js";
import { useDocs } from "../../store/docs.js";
import { useSwarm } from "../../store/swarm.js";
import { usePoll } from "../channels/people.js";
import { Button } from "../ui/button.js";
import { INPUT } from "../ui/field.js";
import { Icon } from "../ui/icon.js";
import { EmptyState, Loading, Notice, Page, PageHeading, Panel, SectionHead } from "../ui/page.js";
import { ArtifactBrowser } from "./artifact-browser.js";

function Notebooks({ workspaceId }: { workspaceId: string }) {
  const docs = useDocs((s) => s.docs[workspaceId]);
  const refresh = useDocs((s) => s.refresh);
  const create = useDocs((s) => s.create);
  const openDoc = useApp((s) => s.openDoc);
  const [busy, setBusy] = useState(false);
  usePoll(() => refresh(workspaceId), 4000);

  async function newNotebook() {
    setBusy(true);
    try {
      openDoc(await create(workspaceId));
    } catch (err) {
      toast.error("Notebook not created", { description: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <SectionHead
        label="Notebooks"
        count={docs?.length}
        hint="Markdown pages you and the crew edit together. A Python block runs on a live kernel that keeps its variables between runs."
        right={
          <Button size="sm" disabled={busy} onClick={() => void newNotebook()} aria-label="New notebook">
            <Icon name="plus" />
            New notebook
          </Button>
        }
      />
      {docs === undefined ? (
        <Loading>Reading the notebooks…</Loading>
      ) : docs.length === 0 ? (
        <section className="k-hairline rounded-overlay">
          <EmptyState icon="book-open" title="No notebooks in this folder yet" action={<Button size="sm" onClick={() => void newNotebook()}>Start a notebook</Button>}>
            Keep results, plots and notes for a program in one page. The lead can write to it from a chat when you ask.
          </EmptyState>
        </section>
      ) : (
        <div className="k-hairline divide-y divide-(--hairline) overflow-hidden rounded-overlay">
          {docs.map((d) => (
            <button key={d.path} type="button" data-notebook-row={d.path} onClick={() => openDoc(d.path)} className="k-hover-row flex w-full items-center gap-3 px-4 py-2.5 text-left outline-none focus-visible:bg-foreground/[0.04]">
              <Icon name="file-text" className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body font-medium text-foreground">{d.title}</span>
                <span className="k-meta block truncate font-mono">{d.path}</span>
              </span>
              <span className="k-meta k-num shrink-0">{relativeTime(d.updatedAt)}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

function Artifacts() {
  const programs = useSwarm((s) => s.programs);
  const details = useSwarm((s) => s.details);
  const refreshProgram = useSwarm((s) => s.refreshProgram);
  const refreshPrograms = useSwarm((s) => s.refreshPrograms);
  const [chosen, setChosen] = useState<string | null>(null);
  usePoll(async () => {
    await refreshPrograms();
    const id = chosen ?? useSwarm.getState().programs?.[0]?.id;
    if (id) await refreshProgram(id);
  }, 4000);
  const id = chosen && programs?.some((p) => p.id === chosen) ? chosen : (programs?.[0]?.id ?? null);
  const program = id ? details[id] : undefined;
  return (
    <>
      <SectionHead
        label="Artifacts"
        hint="Frozen copies of what the swarm produced: the head, each island's elites and the seed. They are read only."
        right={
          programs && programs.length > 1 ? (
            <select aria-label="Program" value={id ?? ""} onChange={(e) => setChosen(e.target.value)} className={cn(INPUT, "h-9 w-auto min-w-48 cursor-pointer py-0 pr-8")}>
              {programs.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : undefined
        }
      />
      {programs === null ? (
        <Loading>Reading the programs…</Loading>
      ) : !id ? (
        <section className="k-hairline rounded-overlay">
          <EmptyState icon="box" title="No artifacts yet">
            Artifacts appear once a program exists. Create one in Programs and its seed shows up here at once.
          </EmptyState>
        </section>
      ) : !program ? (
        <Loading>Opening the artifacts…</Loading>
      ) : (
        <Panel>
          <ArtifactBrowser programId={program.id} seed={program.seed} frontier={program.frontier} />
        </Panel>
      )}
    </>
  );
}

export function NotebooksPage() {
  const ws = useActiveWorkspace();
  const openPicker = useApp((s) => s.setFolderPickerOpen);
  return (
    <Page>
      <PageHeading title="Notebooks" sub="Where results get written up: documents with live Python kernels, beside the artifacts the swarm produced." />
      {ws ? (
        <Notebooks workspaceId={ws.id} />
      ) : (
        <Notice tone="info" action={<Button size="sm" variant="soft" onClick={() => openPicker(true)}>Choose folder</Button>}>
          Notebooks live in a folder. Open one to see its notebooks and start a new one.
        </Notice>
      )}
      <Artifacts />
    </Page>
  );
}
