import type { AskUserAnswer, Goal, SessionRecord, StreamEvent } from "../../shared/types.js";
import { emitChatEvent } from "../chat-events.js";
import type { KernelManager } from "./kernel-manager.js";
import type { Models } from "./models.js";
import type { PiManagerPool } from "./pool.js";
import type { Projection, ProjectionStore } from "./projections.js";

// The one object a session's Kestrel extensions and its PiManager share: who the session is, how to
// reach the UI (events, projection) and the live handles routes call into (ask_user answers, goal control).

export type AskOutcome = { answers: AskUserAnswer[] } | { cancelled: string };

/** ask_user calls that are waiting on the owner, by tool call id. */
export class AskBroker {
  private readonly waiting = new Map<string, { count: number; resolve: (o: AskOutcome) => void }>();

  get pending(): boolean {
    return this.waiting.size > 0;
  }

  wait(toolCallId: string, count: number, signal: AbortSignal | undefined): Promise<AskOutcome> {
    return new Promise((resolve) => {
      const done = (o: AskOutcome) => {
        this.waiting.delete(toolCallId);
        signal?.removeEventListener("abort", onAbort);
        resolve(o);
      };
      const onAbort = () => done({ cancelled: "The owner stopped the run before answering." });
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.set(toolCallId, { count, resolve: done });
    });
  }

  /** "unknown" when no call with that id is waiting; "mismatch" when the answer count differs from the question count. */
  answer(toolCallId: string, answers: AskUserAnswer[]): "ok" | "unknown" | "mismatch" {
    const w = this.waiting.get(toolCallId);
    if (!w) return "unknown";
    if (answers.length !== w.count) return "mismatch";
    w.resolve({ answers });
    return "ok";
  }

  cancelAll(reason: string): void {
    for (const w of [...this.waiting.values()]) w.resolve({ cancelled: reason });
  }
}

/** What the owner can do to a pi goal from the composer's goal row. */
export interface GoalControl {
  current(): Goal | null;
  /** Stops continuing after the current turn; a running turn finishes. */
  pause(): Goal | null;
  resume(): Goal | null;
  drop(): Goal | null;
}

export class SessionHost {
  readonly asks = new AskBroker();
  goal: GoalControl | null = null;

  constructor(
    readonly record: SessionRecord,
    readonly models: Models,
    private readonly projections: ProjectionStore,
    /** Every live session, so crew tools can start and reach the sessions they own. */
    readonly pool: PiManagerPool,
    /** The bridge's Python kernels; this session's is keyed by `record.id`. */
    readonly kernels: KernelManager,
  ) {}

  emit(ev: StreamEvent): void {
    emitChatEvent(this.record.id, ev);
  }

  read(): Projection | null {
    return this.projections.read(this.record.id);
  }

  update(fn: (p: Projection) => void): Projection | null {
    return this.projections.update(this.record.id, fn);
  }
}
