import { useState } from "react";
import type { AskUserAnswer, AskUserPending, CardQuestion, ChatMessage, RunCause } from "../../../shared/types.js";
import { cn } from "../../lib/utils.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icon.js";
import { UpdateRows } from "./update-rows.js";

// Question cards and the compact rows for turns Kestrel started on its own. The goal row
// lives in the composer's status slot (composer-status.tsx).

export function QuestionCard({ question, onAnswer }: { question: CardQuestion; onAnswer: (text: string) => void }) {
  const [custom, setCustom] = useState("");
  return (
    <div className="k-wash my-2 animate-rise-in rounded-overlay p-3.5">
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2.5">
          <span className="size-1.5 shrink-0 rounded-full bg-data" />
          <span className="text-body font-medium text-foreground">Question</span>
          <span className="ml-auto text-micro text-foreground/40">{question.options.length > 1 ? "Pick one" : "Confirm"}</span>
        </div>
        <div>
          <p className="whitespace-pre-wrap text-body font-semibold leading-5 text-foreground">{question.question}</p>
          {question.helpText && <p className="mt-0.5 text-body leading-5 text-muted-foreground">{question.helpText}</p>}
        </div>
        <div className="flex flex-col gap-1.5">
          {question.options.map((o) => (
            <button
              key={o.value}
              type="button"
              onClick={() => onAnswer(o.value)}
              className="k-plate-soft flex items-center gap-3 rounded-plate px-3.5 py-2.5 text-left text-body leading-5 text-foreground/80 transition-[box-shadow,border-color,color] duration-150 ease-out-soft hover:text-foreground active:shadow-recess"
            >
              <span className="flex size-4 shrink-0 items-center justify-center rounded-full border border-border-strong" />
              {o.label}
            </button>
          ))}
        </div>
        {question.allowCustom && (
          <form
            className="flex h-10 items-center gap-2 rounded-keycap border border-border bg-surface-1 py-1 pl-1.5 pr-1 shadow-recess transition-[border-color,box-shadow] duration-150 ease-out-soft focus-within:border-border-strong"
            onSubmit={(e) => {
              e.preventDefault();
              if (custom.trim()) onAnswer(custom.trim());
            }}
          >
            <input
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              placeholder="Or answer in your own words…"
              className="min-w-0 flex-1 bg-transparent px-2 text-body text-foreground outline-none placeholder:text-foreground/40"
            />
            <button type="submit" disabled={!custom.trim()} aria-label="Send answer" className="k-plate-accent flex size-8 shrink-0 items-center justify-center rounded-full disabled:opacity-35 [&_svg]:size-4">
              <Icon name="arrow-up" weight="bold" />
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

const ASK_HINT: Record<AskUserPending["questions"][number]["type"], string> = { single: "Pick one", multi: "Pick any", text: "Your answer" };
const ASK_PLACEHOLDER: Record<AskUserPending["questions"][number]["type"], string> = {
  single: "Or answer in your own words…",
  multi: "Add your own…",
  text: "Type your answer…",
};

/** A pi ask_user call: one step per question, answered together through `/answer` once the last one is done. */
export function AskUserCard({ ask, onSubmit }: { ask: AskUserPending; onSubmit: (answers: AskUserAnswer[]) => Promise<unknown> }) {
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<AskUserAnswer[]>(() => ask.questions.map((q) => (q.type === "multi" ? [] : "")));
  const [custom, setCustom] = useState("");
  const [sending, setSending] = useState(false);
  const q = ask.questions[step];
  const total = ask.questions.length;
  const last = step === total - 1;
  const picked = answers[step];
  const chosen = Array.isArray(picked) ? picked : [];

  const commit = (value: AskUserAnswer) => {
    const next = answers.map((a, i) => (i === step ? value : a));
    setAnswers(next);
    setCustom("");
    if (!last) return setStep(step + 1);
    setSending(true);
    void onSubmit(next).finally(() => setSending(false));
  };
  const toggle = (option: string) => {
    const next = chosen.includes(option) ? chosen.filter((o) => o !== option) : [...chosen, option];
    setAnswers(answers.map((a, i) => (i === step ? next : a)));
  };

  return (
    <div className="k-wash my-2 animate-rise-in rounded-overlay p-3.5">
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2.5">
          <span className="size-1.5 shrink-0 rounded-full bg-data" />
          <span className="text-body font-medium text-foreground">Question</span>
          {total > 1 && (
            <span className="text-micro k-num text-foreground/40">
              {step + 1} of {total}
            </span>
          )}
          <span className="ml-auto text-micro text-foreground/40">{ASK_HINT[q.type]}</span>
        </div>
        {total > 1 && (
          <div className="flex gap-1">
            {ask.questions.map((_, i) => (
              <span
                key={i}
                className={cn(
                  "h-1 flex-1 rounded-full transition-colors duration-200 ease-out-soft",
                  i < step ? "bg-foreground/30" : i === step ? "bg-foreground/70" : "bg-foreground/[0.07]",
                )}
              />
            ))}
          </div>
        )}
        <p className="whitespace-pre-wrap text-body font-semibold leading-5 text-foreground">{q.question}</p>
        {q.type !== "text" && (
          <div className="flex flex-col gap-1.5">
            {(q.options ?? []).map((o) => {
              const on = q.type === "multi" ? chosen.includes(o) : picked === o;
              return (
                <button
                  key={o}
                  type="button"
                  disabled={sending}
                  onClick={() => (q.type === "multi" ? toggle(o) : commit(o))}
                  className={cn(
                    "k-plate-soft flex items-center gap-3 rounded-plate px-3.5 py-2.5 text-left text-body leading-5 transition-[box-shadow,border-color,color] duration-150 ease-out-soft active:shadow-recess",
                    on ? "border-border-strong text-foreground" : "text-foreground/80 hover:text-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "flex size-4 shrink-0 items-center justify-center border transition-colors duration-150",
                      q.type === "multi" ? "rounded-chip" : "rounded-full",
                      on ? "border-primary bg-primary text-primary-foreground" : "border-border-strong",
                    )}
                  >
                    {on && <Icon name="check" weight="bold" className="size-3" />}
                  </span>
                  {o}
                </button>
              );
            })}
          </div>
        )}
        <form
          className="flex h-10 items-center gap-2 rounded-keycap border border-border bg-surface-1 py-1 pl-1.5 pr-1 shadow-recess transition-[border-color,box-shadow] duration-150 ease-out-soft focus-within:border-border-strong"
          onSubmit={(e) => {
            e.preventDefault();
            const text = custom.trim();
            if (text) commit(q.type === "multi" ? [...chosen, text] : text);
          }}
        >
          <input
            key={step}
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            placeholder={ASK_PLACEHOLDER[q.type]}
            autoFocus={q.type === "text"}
            className="min-w-0 flex-1 bg-transparent px-2 text-body text-foreground outline-none placeholder:text-foreground/40"
          />
          <button type="submit" disabled={!custom.trim() || sending} aria-label="Send answer" className="k-plate-accent flex size-8 shrink-0 items-center justify-center rounded-full disabled:opacity-35 [&_svg]:size-4">
            <Icon name="arrow-up" weight="bold" />
          </button>
        </form>
        {(step > 0 || q.type === "multi") && (
          <div className="flex items-center justify-between">
            {step > 0 ? (
              <Button variant="ghost" size="sm" disabled={sending} onClick={() => setStep(step - 1)}>
                Back
              </Button>
            ) : (
              <span />
            )}
            {q.type === "multi" && (
              <Button variant="outline" size="sm" disabled={sending} onClick={() => commit(chosen)}>
                {last ? "Submit" : "Next"}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const CAUSE_ROW: Record<RunCause, { icon: string; label: string }> = {
  "goal-continuation": { icon: "flag", label: "Kept going on the goal" },
  "agent-update": { icon: "bell", label: "Agent update" },
  recovery: { icon: "rotate-cw", label: "Picked up again after a model error" },
  trigger: { icon: "heart-pulse", label: "Woken by trigger" },
};

/** The row for a turn Kestrel started on its own, labelled by what woke the agent. `sessionId` is the session that received it. */
export function CauseRow({ message, sessionId }: { message: ChatMessage & { meta: { kind: RunCause } }; sessionId?: string }) {
  if (message.meta.kind === "agent-update") return <UpdateRows message={message} sessionId={sessionId} />;
  const row = CAUSE_ROW[message.meta.kind];
  const detail = message.text.replace(/\s+/g, " ").trim();
  return (
    <div className="flex min-w-0 items-center gap-2 py-2 text-note text-muted-foreground" title={message.text || undefined}>
      <Icon name={row.icon} className="size-3.5 shrink-0" />
      <span className="shrink-0">{row.label}</span>
      {detail && <span className="min-w-0 truncate text-foreground/40">{detail}</span>}
    </div>
  );
}
