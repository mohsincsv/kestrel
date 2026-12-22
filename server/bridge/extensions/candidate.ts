import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { agentPrompt, CANDIDATE_ACTIONS, runCandidateAction, runCandidateTry, type SessionMeter, trajectoryAccess } from "../../swarm/agent-session.js";
import { PROBE_LANGUAGES } from "../../swarm/sandbox.js";
import type { SessionHost } from "../host.js";
import { reply, stringEnum } from "./util.js";

// The candidate tool: an agent trajectory's only way to read and change its parent artifact, and the hooks that meter its model
// calls. Every action goes through the trajectory's sandbox, never the file system, so the session is confined by construction.

const Params = Type.Object({
  action: stringEnum(CANDIDATE_ACTIONS),
  path: Type.Optional(Type.String({ description: "A path relative to the artifact's root. For list, an optional folder to list." })),
  content: Type.Optional(Type.String({ description: "write: the file's complete new content. run: the code." })),
  language: Type.Optional(stringEnum(PROBE_LANGUAGES)),
});
type Params = Static<typeof Params>;

const DESCRIPTION =
  "Your working copy of the artifact. `list` shows its files, `read` returns a file, `write` replaces a file with `content` (creating it when new), `delete` removes one. Paths are relative to the artifact's root; absolute paths and `..` are refused. `check` scores the copy on the verifier's first rung. `run` runs the code in `content`, a JavaScript module or, with `language` python, a Python script. It starts in the artifact's root, so `./src/x.mjs` imports work, can read the files but not change them, has no network, and returns what it printed.";

export function candidateTool(host: SessionHost): ExtensionFactory {
  return (pi) => {
    const access = () => trajectoryAccess(host.record.id);

    pi.registerTool(
      defineTool({
        name: "candidate",
        label: "Candidate",
        description: DESCRIPTION,
        parameters: Params,
        async execute(_id, p: Params) {
          const a = access();
          if (!a) return reply("This trajectory is over.", true);
          const out = p.action === "check" || p.action === "run" ? await runCandidateTry(a, { action: p.action, code: p.content, language: p.language }) : runCandidateAction(a, { ...p, action: p.action });
          return reply(out.text, out.isError);
        },
      }),
    );

    // pi appends the working folder to any prompt it builds. Forcing the prompt makes the handoff the whole of it.
    pi.on("before_agent_start", () => {
      const a = access();
      return a ? { systemPrompt: agentPrompt(a.handoff, a.meter.maxTurns) } : undefined;
    });

    // The request is reserved before it is sent. When the reservation is refused the session is aborted, which aborts the
    // request's own signal, so nothing is sent. A hook that throws would only be logged, which is why this aborts instead.
    pi.on("before_provider_request", (event, ctx) => {
      const a = access();
      if (!a) return void ctx.abort();
      try {
        a.meter.begin(JSON.stringify(event.payload), ctx.model?.maxTokens ?? 0);
        a.renew();
      } catch (err) {
        a.meter.stop(err);
        ctx.abort();
      }
    });

    pi.on("message_end", (event) => {
      if (event.message.role === "assistant") access()?.meter.end(event.message as Parameters<SessionMeter["end"]>[0]);
    });
  };
}
