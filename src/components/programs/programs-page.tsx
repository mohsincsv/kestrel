import { useState } from "react";
import { useActiveWorkspace, useApp } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { usePoll } from "../channels/people.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { EmptyState, Loading, Notice, Page, PageHeading } from "../ui/page.js";
import { createProgram, NewProgramDialog, useExamples } from "./new-program-dialog.js";
import { ProgramCard } from "./program-card.js";

export function ProgramsPage() {
  const programs = useSwarm((s) => s.programs);
  const runs = useSwarm((s) => s.runs);
  const error = useSwarm((s) => s.errors.programs);
  const refreshPrograms = useSwarm((s) => s.refreshPrograms);
  const refreshRuns = useSwarm((s) => s.refreshRuns);
  const ws = useActiveWorkspace();
  const openPicker = useApp((s) => s.setFolderPickerOpen);
  const { examples } = useExamples();
  const creating = useSwarm((s) => s.creating);
  const setCreating = useSwarm((s) => s.setCreating);
  const [busy, setBusy] = useState(false);
  usePoll(async () => {
    await Promise.all([refreshPrograms(), refreshRuns()]);
  }, 3000);

  const example = examples.find((e) => e.id === "faster-dedupe");
  async function startExample() {
    if (!example || busy) return;
    setBusy(true);
    await createProgram(example.path);
    setBusy(false);
  }

  return (
    <Page>
      <PageHeading
        title="Programs"
        sub="A program is a problem the swarm keeps working on. Its frontier is the best result a hidden verifier has confirmed so far."
        right={
          <Button size="sm" onClick={() => setCreating(true)}>
            <Icon name="plus" />
            New program
          </Button>
        }
      />
      {!ws && (
        <Notice
          tone="info"
          action={
            <Button size="sm" variant="soft" onClick={() => openPicker(true)}>
              <Icon name="folder-open" />
              Choose folder
            </Button>
          }
        >
          Programs run without a folder. To talk to the crew about them, open a folder and use the Feed.
        </Notice>
      )}
      {error && (
        <Notice action={<Button size="sm" variant="soft" onClick={() => void refreshPrograms()}>Retry</Button>}>
          Kestrel could not read your programs: {error}. Check that Kestrel is still running, then retry.
        </Notice>
      )}
      {programs === null && !error ? (
        <Loading>Reading your programs…</Loading>
      ) : programs !== null && programs.length === 0 ? (
        <section className="k-hairline rounded-overlay">
          <EmptyState
            icon="target"
            title="No programs yet"
            action={
              <>
                {example && (
                  <Button size="sm" disabled={busy} onClick={() => void startExample()}>
                    <Icon name="flask-conical" />
                    {busy ? "Creating…" : `Start with ${example.name}`}
                  </Button>
                )}
                <Button size="sm" variant="soft" onClick={() => setCreating(true)}>
                  <Icon name="folder-open" />
                  Use my own folder
                </Button>
              </>
            }
          >
            {example
              ? `The bundled example, ${example.name}, makes a small JavaScript function faster without changing what it returns. It takes a minute to set up and shows every part of the workbench. New program lists the others.`
              : "Point Kestrel at a folder with program.json, a seed/ folder to start from and a verifier/ folder the workers never see."}
          </EmptyState>
        </section>
      ) : (
        <div className="grid items-stretch gap-4 @min-[40rem]:grid-cols-2 @min-[64rem]:grid-cols-3">
          {programs?.map((p) => (
            <ProgramCard key={p.id} program={p} latest={runs?.find((r) => r.programId === p.id)} />
          ))}
        </div>
      )}
      <NewProgramDialog open={creating} onOpenChange={setCreating} />
    </Page>
  );
}
