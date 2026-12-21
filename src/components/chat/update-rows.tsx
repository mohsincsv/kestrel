import { useEffect, useMemo } from "react";
import type { ChatMessage } from "../../../shared/types.js";
import { parseUpdateLine } from "../../../shared/update-line.js";
import { describeUpdate, runOfLine } from "../../lib/update-rows.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { useCrew } from "../../store/crew.js";
import { ActorAvatar, usePeople } from "../channels/people.js";
import { Dot } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { RUN_STATUS } from "./crew-activity.js";
import { ROW } from "./tool-activity.js";

/**
 * An agent-update turn: one row per update line, in words, with the agent's avatar ("Scout finished · SCOUT-FOUND-7").
 * A row opens the run's session as a tab. A line of a kind this does not know keeps the raw "Agent update" row.
 */
export function UpdateRows({ message, sessionId }: { message: ChatMessage; sessionId?: string }) {
  const lines = useMemo(() => message.text.split("\n").map((l) => l.trim()).filter(Boolean), [message.text]);
  const runs = useCrew((s) => (sessionId ? s.byParent[sessionId] : undefined));
  const openRun = useApp((s) => s.openRun);
  const { nameOf } = usePeople();
  const rows = lines.map((raw) => {
    const line = parseUpdateLine(raw);
    const run = line ? runOfLine(line, runs, message.createdAt) : undefined;
    return { raw, line, run, row: line ? describeUpdate(line, run, (id) => nameOf("agent", id)) : null };
  });
  const missing = rows.some((r) => r.row && !r.run);
  useEffect(() => {
    if (sessionId && missing) void useCrew.getState().refreshRuns(sessionId);
  }, [sessionId, missing]);

  return (
    <div className="py-1" data-update-rows>
      {rows.map(({ raw, row }, i) =>
        row ? (
          <button
            key={i}
            type="button"
            disabled={!row.sessionId}
            onClick={() => row.sessionId && openRun(row.sessionId)}
            title={row.sessionId ? "Open this run" : raw}
            data-update-row={row.status}
            className={cn(ROW, "h-8 text-body text-foreground/45")}
          >
            <Icon name="corner-down-right" className="size-[14px] shrink-0" />
            <ActorAvatar kind="agent" id={row.agentId} name={nameOf("agent", row.agentId)} size={18} />
            <span className="shrink-0 font-medium text-foreground/85">{row.headline}</span>
            {row.detail && <span className={cn("min-w-0 truncate", row.status === "failed" && "text-fault-ink/80")}>· {row.detail}</span>}
            <Dot tone={RUN_STATUS[row.status].tone} className="ml-auto" />
          </button>
        ) : (
          <div key={i} className="flex min-w-0 items-center gap-2 py-2 text-note text-muted-foreground" title={raw}>
            <Icon name="bell" className="size-3.5 shrink-0" />
            <span className="shrink-0">Agent update</span>
            <span className="min-w-0 truncate text-foreground/40">{raw}</span>
          </div>
        ),
      )}
    </div>
  );
}
