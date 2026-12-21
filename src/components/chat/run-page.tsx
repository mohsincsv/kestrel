import { useEffect, useLayoutEffect, useRef } from "react";
import type { ChatMessage, RunCause } from "../../../shared/types.js";
import { findRunBySession, runIsActive, useCrew, useCrewPolling, useSecondTick } from "../../store/crew.js";
import { ActorAvatar, usePeople } from "../channels/people.js";
import { Dot } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { CauseRow } from "./crew-ui.js";
import { elapsed, RUN_STATUS } from "./crew-activity.js";
import { AssistantMessage, UserMessage } from "./message.js";
import { RunComposer, runComposerMode, RunReadOnly } from "./run-composer.js";

// A specialist's, task's or channel session's transcript as a work-area tab. Rows come
// from GET /api/runs/:sessionId and stay live through its stream; the header's status from the parent's runs. A composer
// under the transcript messages the run when it can take one.

const STICKY_PX = 96;

export function RunPage({ sessionId }: { sessionId: string }) {
  const watch = useCrew((s) => s.watchSession);
  const session = useCrew((s) => s.sessions[sessionId]);
  const run = useCrew((s) => findRunBySession(s.byParent, sessionId));
  const { crew, nameOf } = usePeople();
  const scrollRef = useRef<HTMLDivElement>(null);
  const sticky = useRef(true);
  useEffect(() => watch(sessionId), [sessionId, watch]);
  useCrewPolling(session?.record.parentId ?? "", Boolean(session?.running), session?.updatedAt ?? "");
  const now = useSecondTick(Boolean(run && runIsActive(run)));
  const messages = session?.messages ?? [];
  const last = messages[messages.length - 1];
  const growth = `${messages.length}:${last?.text.length ?? 0}:${last?.tools?.length ?? 0}`;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && sticky.current) el.scrollTop = el.scrollHeight;
  }, [growth]);

  if (!session) {
    return (
      <div className="flex h-full animate-appear flex-col items-center justify-center gap-4" role="status">
        <Icon name="loader-2" size={22} className="animate-spin text-muted-foreground" />
        <span className="text-body text-muted-foreground">Opening transcript…</span>
      </div>
    );
  }

  const agentId = session.record.agentId;
  const name = nameOf("agent", agentId);
  const what = run?.kind === "task" ? `Task ${run.taskId}` : session.record.kind === "specialist" ? "Specialist session" : `${session.record.kind.charAt(0).toUpperCase()}${session.record.kind.slice(1)} session`;
  const status = run ? RUN_STATUS[run.status] : session.running ? RUN_STATUS.running : null;
  const time = run?.startedAt ? elapsed((run.endedAt ? Date.parse(run.endedAt) : now) - Date.parse(run.startedAt)) : null;
  const avatar = <ActorAvatar kind="agent" id={agentId} name={name} size={20} className="shrink-0" />;
  const mode = runComposerMode(session, run, { agent: name, lead: crew.find((a) => a.role === "Lead")?.name ?? "the lead" });

  return (
    <div data-run-page={sessionId} className="kestrel-pane relative flex h-full flex-col">
      <div className="shrink-0 border-b border-(--hairline) px-4 @min-[40rem]:px-6">
        <div className="mx-auto flex h-11 w-full max-w-[820px] items-center gap-2.5">
          {avatar}
          <span className="shrink-0 text-body font-medium text-foreground">{name}</span>
          <span className="min-w-0 truncate text-note text-foreground/45">{what}</span>
          {status && (
            <span data-run-status={run?.status ?? "running"} className="ml-auto flex shrink-0 items-center gap-1.5 text-note k-num text-muted-foreground">
              <Dot tone={status.tone} live={status.live} />
              {status.label}
              {time && <span>· {time}</span>}
            </span>
          )}
          {mode.kind === "read-only" && <span className={`${status ? "" : "ml-auto "}shrink-0 text-[12px] text-foreground/35`}>Read-only</span>}
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            sticky.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_PX;
          }}
          className="hide-scrollbar h-full overflow-y-auto"
        >
          <div className="px-4 @min-[40rem]:px-6">
            <div className="mx-auto w-full max-w-[820px] py-5">
              {messages.map((m, i) =>
                m.role === "user" ? (
                  m.meta ? <CauseRow key={m.id} message={m as ChatMessage & { meta: { kind: RunCause } }} sessionId={sessionId} /> : <UserMessage key={m.id} message={m} />
                ) : (
                  <AssistantMessage key={m.id} message={m} isLast={i === messages.length - 1} running={session.running} agentId={agentId} agentName={name} />
                ),
              )}
              {!messages.length && <p className="py-8 text-center text-body text-muted-foreground">No transcript yet.</p>}
            </div>
          </div>
        </div>
      </div>
      {mode.kind !== "loading" && (
        <div className="relative z-10 shrink-0 px-4 pb-4 pt-1 @min-[40rem]:px-6">
          <div className="mx-auto w-full max-w-[820px]">
            {mode.kind === "read-only" ? <RunReadOnly why={mode.why} /> : <RunComposer sessionId={sessionId} mode={mode.kind} agentName={name} messages={messages} />}
          </div>
        </div>
      )}
    </div>
  );
}
