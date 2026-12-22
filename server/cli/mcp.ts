// `kestrel mcp`: the command line's operations as MCP tools over stdio, for a coding agent. stdout is the MCP channel, so nothing here prints.
import { isAbsolute } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { fmtUsd } from "../../shared/swarm-format.js";
import { checkProgram } from "../swarm/program-check.js";
import { EngineClient } from "./client.js";
import { createStarter, followRun, overview, readRun, saveArtifact, startRun, stopRun } from "./operations.js";
import { checkText, overviewText, reportText } from "./text.js";

/** Many clients give up on a tool call after a minute, so no call waits longer than this. */
const LONGEST_WAIT_S = 50;

const INSTRUCTIONS = `Kestrel improves something you can score. Waves of short-lived agents each change a copy of the files, a verifier you wrote judges every change, and only a version that measures better than the best so far is kept.
Use it when a program can judge the result (tests plus a number) and one attempt is unlikely to be the best one. Do not use it for work with no score.
1. init a starter program, then replace its seed, verifier and holdout with your own. 2. check it until it is ready; this calls no model. 3. run it. Runs spend the owner's money on models, inside caps you can lower and not raise. 4. result with wait_seconds until it has stopped. 5. result with save_to, then copy what you want into the project yourself.
Report the readings result gives, and say so when nothing was promoted.`;

type Answer = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };

const answer = (text: string, data: object): Answer => ({ content: [{ type: "text", text }], structuredContent: { ...data } });

const folder = z.string().refine(isAbsolute, "must be an absolute path");
const count = z.number().int().positive();

/** What an MCP caller may do is what the command line may do, by the same names. */
export async function serveMcp(version: string): Promise<void> {
  const server = new McpServer({ name: "kestrel", version }, { instructions: INSTRUCTIONS });
  const engine = () => EngineClient.connect();
  /** A failure is an answer the agent can act on, and never ends the server. */
  const tell = <A extends unknown[]>(job: (...args: A) => Promise<Answer>) => async (...args: A): Promise<Answer> => {
    try {
      return await job(...args);
    } catch (err) {
      return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
    }
  };

  server.registerTool(
    "status",
    { title: "What Kestrel is set up to do", description: "The jail, the model behind each job, today's spend against the owner's caps, the programs and the latest runs.", annotations: { readOnlyHint: true, openWorldHint: false } },
    tell(async () => {
      const view = await overview(await engine());
      return answer(overviewText(view), view);
    }),
  );

  server.registerTool(
    "init",
    {
      title: "Write a starter program",
      description: "Writes a small working program to a new folder: program.json, seed/ (what the agents improve), verifier/ (three rungs: smoke, correctness, score) and holdout/ (cases the agents never see). It passes check as it is. Replace its parts with your own problem.",
      inputSchema: { folder: folder.describe("A new or empty folder.") },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    tell(async (args) => {
      const made = createStarter(args.folder);
      return answer(`Wrote a starter program to ${made.folder}: ${made.files.join(", ")}. Read verifier/lib.mjs first.`, made);
    }),
  );

  server.registerTool(
    "check",
    {
      title: "Check a program without spending money",
      description: "Tries a program folder the way a run would, with no model call: the unchanged seed on every rung, how much better the same files can look by luck, and whether an empty candidate gets through. Runs the folder's own verifier scripts outside the jail, so read them first when you did not write them. Takes as long as about nine runs of the top rung.",
      inputSchema: { folder: folder.describe("The program folder.") },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    tell(async (args, extra) => {
      const token = extra._meta?.progressToken;
      let done = 0;
      const result = await checkProgram(args.folder, {
        signal: extra.signal,
        onStep: (message) => {
          if (token !== undefined) void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++done, message } }).catch(() => {});
        },
      });
      return answer(checkText(result), result);
    }),
  );

  server.registerTool(
    "run",
    {
      title: "Start a run",
      description: "Starts a run and returns at once with its id. It calls models, which costs the owner money, and stops at the cap. The same folder, unchanged, carries on from the best version so far. Follow it with result.",
      inputSchema: {
        program: z.string().describe("The absolute path of a program folder, or the id of a program Kestrel already has."),
        waves: count.optional().describe("How many waves. The program's own setting, or 6, when left out."),
        wave_size: count.optional().describe("Agents a wave."),
        concurrency: count.optional().describe("Agents at work at the same time, up to 8."),
        cap_usd: z.number().positive().optional().describe("The most this run may spend. It can lower the owner's cap and not raise it."),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    tell(async (args) => {
      const started = await startRun(await engine(), args.program, { waves: args.waves, waveSize: args.wave_size, concurrency: args.concurrency, runCapUsd: args.cap_usd });
      const data = { runId: started.run.id, programId: started.program.id, capUsd: started.capUsd };
      return answer(`${data.runId} started on ${started.program.name}, spending at most ${fmtUsd(data.capUsd)}. Call result with run_id ${data.runId} and wait_seconds ${LONGEST_WAIT_S} until it has stopped.`, data);
    }),
  );

  server.registerTool(
    "result",
    {
      title: "What a run proved",
      description: "Each promotion with the two readings behind it, the files that differ from the seed, and what it cost. Works on a run that is still going: wait_seconds holds the call until it stops or the time is up. save_to writes the best version's files.",
      inputSchema: {
        run_id: z.string(),
        wait_seconds: z.number().min(0).max(LONGEST_WAIT_S).optional(),
        save_to: folder.optional().describe("A new or empty folder for the best version."),
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    tell(async (args, extra) => {
      const client = await engine();
      if (args.wait_seconds) await followRun(client, args.run_id, { timeoutMs: args.wait_seconds * 1000, signal: extra.signal });
      const report = await readRun(client, args.run_id);
      const saved = args.save_to === undefined ? undefined : saveArtifact(report, args.save_to);
      return answer(reportText(report, saved), { ...report, ...(saved ? { savedTo: saved } : {}) });
    }),
  );

  server.registerTool(
    "stop",
    { title: "End a run", description: "Ends a run. What it promoted so far stays.", inputSchema: { run_id: z.string() }, annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false } },
    tell(async (args) => {
      const client = await engine();
      await stopRun(client, args.run_id);
      const report = await readRun(client, args.run_id);
      return answer(reportText(report), { ...report });
    }),
  );

  const closed = new Promise<void>((done) => (server.server.onclose = done));
  process.stdin.once("end", () => void server.close());
  await server.connect(new StdioServerTransport());
  await closed;
}
