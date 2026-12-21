import { lazy, Suspense, useMemo } from "react";
import { toolActivity } from "../../../shared/swarm-monitor.js";
import type { ChatSession, CrewRun } from "../../../shared/types.js";
import { useApp } from "../../store/app.js";
import { useCrew } from "../../store/crew.js";
import { usePeople } from "../channels/people.js";
import { ComposerIconButton } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import type { FileTouch, LeadState } from "./swarm-graph-model.js";

// The chat's way into the swarm graph: the toggle in the composer's
// toolbar, and the stage itself, fed from the chat and the crew store's polled runs.

const SwarmGraphStage = lazy(() => import("./swarm-graph-stage.js"));
const NO_RUNS: CrewRun[] = [];
const FILE_TOOLS: Record<string, FileTouch["action"]> = { write: "Write", Write: "Write", edit: "Edit", Edit: "Edit" };

export function SwarmGraphToggle({ active, onToggle }: { active: boolean; onToggle: () => void }) {
  return (
    <ComposerIconButton active={active} aria-pressed={active} aria-label="Toggle swarm graph" title="Swarm graph" onClick={onToggle}>
      <Icon name="box" />
    </ComposerIconButton>
  );
}

function leadState(chat: ChatSession, name: string): LeadState {
  const last = chat.messages.at(-1);
  const tool = last?.role === "assistant" ? [...(last.tools ?? [])].reverse().find((t) => t.status === "running" && !t.parentToolUseId) : undefined;
  const base = { agentId: chat.agentId, name };
  if (chat.pendingQuestion) return { ...base, status: "paused", statusWord: "Needs you" };
  if (chat.running) return { ...base, status: "running", statusWord: "Running", activity: tool ? toolActivity(tool.name) : "Thinking" };
  if (last?.role === "assistant" && last.error) return { ...base, status: "failed", statusWord: "Failed" };
  return { ...base, status: "idle", statusWord: "Idle" };
}

/** The files the chat's own tool calls wrote or edited, oldest first, each once at its latest touch. */
function touchedFiles(messages: ChatSession["messages"]): FileTouch[] {
  const touches = new Map<string, FileTouch>();
  for (const m of messages) {
    for (const t of m.tools ?? []) {
      const action = FILE_TOOLS[t.name];
      const path = t.input?.path ?? t.input?.file_path;
      if (!action || typeof path !== "string" || t.status === "error") continue;
      touches.delete(path);
      touches.set(path, { path, action });
    }
  }
  return [...touches.values()];
}

function StageLoading() {
  return (
    <div role="status" className="flex h-full animate-appear flex-col items-center justify-center gap-3">
      <Icon name="loader-2" size={20} className="animate-spin text-muted-foreground" />
      <span className="shimmer-text text-body">Starting the graph…</span>
    </div>
  );
}

export function ChatSwarmGraph({ chat, agentName }: { chat: ChatSession; agentName: string }) {
  const runs = useCrew((s) => s.byParent[chat.id]) ?? NO_RUNS;
  const openRun = useApp((s) => s.openRun);
  const { nameOf } = usePeople();
  const crewName = useMemo(() => (agentId: string) => nameOf("agent", agentId), [nameOf]);
  const lead = leadState(chat, agentName);
  const stableLead = useMemo(() => lead, [lead.status, lead.statusWord, lead.activity, lead.name, lead.agentId]);
  const touched = touchedFiles(chat.messages);
  const files = useMemo(() => touched, [touched.map((f) => `${f.action}:${f.path}`).join("|")]);
  return (
    <Suspense fallback={<StageLoading />}>
      <SwarmGraphStage chatId={chat.id} lead={stableLead} runs={runs} files={files} nameOf={crewName} onOpen={openRun} />
    </Suspense>
  );
}
