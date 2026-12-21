import { randomUUID } from "node:crypto";
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AskUserAnswer, AskUserPending, AskUserQuestion } from "../../../shared/types.js";
import type { SessionHost } from "../host.js";
import { now, reply, stringEnum } from "./util.js";

// ask_user: the call stays pending, with a question card on screen, until the owner
// answers through POST /api/chats/:id/answer, skips it by sending a message, or stops the run.

function formatAnswers(questions: AskUserQuestion[], answers: AskUserAnswer[]): string {
  return questions
    .map((q, i) => {
      const a = answers[i];
      const text = Array.isArray(a) ? a.join(", ") || "(none picked)" : a?.trim() || "(no answer)";
      return `${i + 1}. ${q.question}\nAnswer: ${text}`;
    })
    .join("\n\n");
}

export function askUser(host: SessionHost): ExtensionFactory {
  return (pi) => {
    pi.registerTool(
      defineTool({
        name: "ask_user",
        label: "Ask the owner",
        description:
          "Ask the owner one to six questions and wait for their answers. Use it when you need their decision and cannot reasonably pick yourself: a real trade-off, something costly or outward-facing, or facts only they know. single = pick one option, multi = pick any, text = a written answer. The call returns their answers, or says that they skipped or stopped.",
        parameters: Type.Object({
          questions: Type.Array(
            Type.Object({
              question: Type.String({ minLength: 1, maxLength: 600 }),
              type: stringEnum(["single", "multi", "text"] as const),
              options: Type.Optional(
                Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 12, uniqueItems: true, description: "2 to 12 choices; needed for single and multi." }),
              ),
            }),
            { minItems: 1, maxItems: 6 },
          ),
        }),
        async execute(toolCallId, { questions }, signal) {
          const bad = questions.findIndex((q) => q.type !== "text" && (q.options?.length ?? 0) < 2);
          if (bad >= 0) return reply(`Question ${bad + 1} is a ${questions[bad].type} question, so it needs 2 to 12 options.`, true);
          const clean: AskUserQuestion[] = questions.map((q) => (q.type === "text" ? { question: q.question, type: q.type } : { question: q.question, type: q.type, options: q.options }));
          const pending: AskUserPending = { id: `q-${randomUUID().slice(0, 8)}`, toolCallId, questions: clean, createdAt: now() };
          host.update((p) => {
            p.pendingQuestion = pending;
          });
          host.emit({ type: "question", question: pending });
          const outcome = await host.asks.wait(toolCallId, clean.length, signal);
          host.update((p) => {
            if (p.pendingQuestion && "toolCallId" in p.pendingQuestion && p.pendingQuestion.toolCallId === toolCallId) p.pendingQuestion = null;
          });
          host.emit({ type: "question", question: null });
          return reply("cancelled" in outcome ? outcome.cancelled : formatAnswers(clean, outcome.answers));
        },
      }),
    );
  };
}
