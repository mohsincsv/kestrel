import { useState } from "react";
import type { SwarmMonitorView } from "../../../shared/swarm-monitor.js";
import { useApp } from "../../store/app.js";
import { useSwarm } from "../../store/swarm.js";
import { usePoll } from "../channels/people.js";
import { floatSwarmMonitor, openThread, SwarmMonitorPanel } from "../swarm/swarm-monitor.js";
import { fmtUsd } from "../../../shared/swarm-format.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { EmptyState, Loading, Notice, Page, PageHeading, Panel, SectionHead, Stat, StatStrip } from "../ui/page.js";
import { RunTable } from "./run-table.js";

export function RunsPage() {
  const runs = useSwarm((s) => s.runs);
  const programs = useSwarm((s) => s.programs);
  const cascade = useSwarm((s) => s.cascade);
  const error = useSwarm((s) => s.errors.runs);
  const refreshAll = useSwarm((s) => s.refreshAll);
  const setView = useApp((s) => s.setView);
  const [monitor, setMonitor] = useState<SwarmMonitorView>({ workspaces: [] });
  usePoll(async () => {
    await refreshAll();
    const res = await fetch("/api/swarm/monitor");
    if (res.ok) setMonitor((await res.json()) as SwarmMonitorView);
  }, 3000);
  const names = new Map(programs?.map((p) => [p.id, p.name]));
  const running = runs?.filter((r) => r.status === "running") ?? [];
  const promotions = runs?.reduce((n, r) => n + r.promotions, 0) ?? 0;

  return (
    <Page>
      <PageHeading title="Swarm runs" sub="Every run, live or finished. Open one to watch its graph and read what each worker did." />
      {error && (
        <Notice action={<Button size="sm" variant="soft" onClick={() => void refreshAll()}>Retry</Button>}>
          Kestrel could not read the runs: {error}. Check that Kestrel is still running, then retry.
        </Notice>
      )}
      <StatStrip>
        <Stat label="Running now" value={running.length} caption={running.length ? running.map((r) => r.id).join(", ") : "All quiet"} tone={running.length ? "warn" : undefined} />
        <Stat label="Runs" value={runs?.length ?? "none"} caption={`${promotions} promotions in all`} />
        <Stat label="Spent today" value={cascade ? fmtUsd(cascade.spend.dayUsd) : "none"} caption={cascade ? `of ${fmtUsd(cascade.spend.dayCapUsd)} a day` : "Reading the ledger…"} />
        <Stat label="Model calls today" value={cascade?.spend.calls ?? "none"} caption="From the spend ledger" />
      </StatStrip>
      {runs === null && !error ? (
        <Loading>Reading the runs…</Loading>
      ) : runs !== null && runs.length === 0 ? (
        <section className="k-hairline rounded-overlay">
          <EmptyState icon="orbit" title="No runs yet" action={<Button size="sm" onClick={() => setView({ kind: "home" })}>Open Programs</Button>}>
            A run sends waves of workers at a program's frontier. Pick a program and press Start run, and it appears here with a live graph.
          </EmptyState>
        </section>
      ) : (
        runs && <RunTable runs={runs} names={names} />
      )}
      <SectionHead
        label="Swarm monitor"
        hint="Chats and channel conversations your crew is working in right now, in every folder."
        right={
          <Button size="sm" variant="soft" onClick={() => void floatSwarmMonitor()}>
            <Icon name="external-link" />
            Float the monitor
          </Button>
        }
      />
      <Panel flush>
        <SwarmMonitorPanel view={monitor} onOpen={({ workspace, thread }) => void openThread(workspace.workspaceId, thread.kind, thread.sessionId)} />
      </Panel>
    </Page>
  );
}
