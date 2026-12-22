// U33: `kestrel mcp`, driven by an MCP client the way a coding agent drives it: write a starter, check it, start a run, wait in short
// calls, save the best version. A failure is an answer and never ends the server, and a run outlives the server that started it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Overview } from "../../server/cli/operations.js";
import type { ProgramCheck } from "../../server/swarm/program-check.js";
import type { RunReport } from "../../shared/swarm.js";
import { check, finish } from "./harness.js";
import { alive, ENV, health, KESTREL, mine, tmp, until, work } from "./headless.js";
import { writeNumbersProgram } from "./swarm-fixture.js";

interface Called<T> {
  text: string;
  data: T;
  isError: boolean;
  ms: number;
}
async function open() {
  const client = new Client({ name: "u33", version: "0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [KESTREL, "mcp"], cwd: tmp, env: { ...process.env, ...ENV } as Record<string, string>, stderr: "ignore" });
  await client.connect(transport);
  const call = async <T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}, onprogress?: (p: { message?: string }) => void): Promise<Called<T>> => {
    const since = Date.now();
    const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000, ...(onprogress ? { onprogress } : {}) })) as { content: { text: string }[]; structuredContent?: T; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), data: r.structuredContent as T, isError: Boolean(r.isError), ms: Date.now() - since };
  };
  return { client, call, pid: transport.pid! };
}

const agent = await open();
console.log("== what an agent is told");
const { tools } = await agent.client.listTools();
check("the six tools are the command line's own operations", tools.map((t) => t.name).sort().join() === "check,init,result,run,status,stop", tools.map((t) => t.name));
check("the server says when to use Kestrel, when not to, and in what order", /Do not use it for work with no score/.test(agent.client.getInstructions() ?? "") && /check it until it is ready/.test(agent.client.getInstructions() ?? ""));
check("the tool that spends money says so, and so does its cap", /costs the owner money/.test(tools.find((t) => t.name === "run")!.description!) && tools.find((t) => t.name === "status")!.annotations?.readOnlyHint === true);

console.log("== from nothing to a checked program");
const starter = join(work, "mine");
const made = await agent.call<{ folder: string; files: string[] }>("init", { folder: starter });
check("init writes a complete program", !made.isError && ["program.json", "seed/solve.mjs", "verifier/lib.mjs", "holdout/cases.json"].every((f) => made.data.files.includes(f) && existsSync(join(starter, f))), made);
check("init never writes into a folder that has something in it", (await agent.call("init", { folder: starter })).isError);
const steps: string[] = [];
const checked = await agent.call<ProgramCheck>("check", { folder: starter }, (p) => steps.push(p.message ?? ""));
check("the starter passes its own check with nothing to fix or to warn about, and progress arrives on the way", checked.data.ok && !checked.data.problems.length && !checked.data.warnings.length && checked.data.noise! < checked.data.minImprovement! / 2 && steps.length >= 9 && /Ready to run\.$/.test(checked.text), { checked, steps });
check("checking starts no engine", (await health()) === null);

console.log("== a run, in calls shorter than a client's patience");
writeNumbersProgram(join(work, "numbers"), { run: { waves: 2, waveSize: 2, concurrency: 2 } });
const started = await agent.call<{ runId: string; capUsd: number }>("run", { program: join(work, "numbers"), cap_usd: 0.25 });
check("run returns at once with an id, the cap in force and what to call next", !started.isError && started.data.capUsd === 0.25 && started.text.includes(`Call result with run_id ${started.data.runId}`), started);
let result = await agent.call<RunReport>("result", { run_id: started.data.runId, wait_seconds: 20 });
check("result waits for the end and gives the evidence as text and as data", result.data.run.status === "stopped" && result.data.promotions.length >= 1 && /proof {3}v2 read/.test(result.text), result);
const best = join(work, "best");
result = await agent.call<RunReport>("result", { run_id: started.data.runId, save_to: best });
check("save_to writes the best version, and the program folder keeps its own files", !result.isError && Number(readFileSync(join(best, "a.txt"), "utf8")) === result.data.run.bestScore && readFileSync(join(work, "numbers/seed/a.txt"), "utf8") === "0\n", result);

console.log("== mistakes are answers");
const bad = [await agent.call("run", { program: "nowhere" }), await agent.call("result", { run_id: "run-00000000" }), await agent.call("check", { folder: "relative/path" }), await agent.call("result", { run_id: started.data.runId, save_to: best })];
check("an unknown program, an unknown run, a relative path and a full folder each come back as an error that says why", bad.every((r) => r.isError) && /neither a folder with a program\.json nor a program/.test(bad[0].text) && /No run run-00000000/.test(bad[1].text) && /absolute path/.test(bad[2].text) && /is not empty/.test(bad[3].text), bad.map((r) => r.text));
const view = await agent.call<Overview>("status");
check("and the server goes on answering", !view.isError && view.data.engine === "alone" && view.data.runs.length === 1 && /at most \$2\.00 a run/.test(view.text), view);

console.log("== a run outlives the agent that started it");
writeNumbersProgram(join(work, "long"), { name: "Long", run: { waves: 60, waveSize: 1, concurrency: 1 } });
const long = await agent.call<{ runId: string }>("run", { program: join(work, "long") });
const peek = await agent.call<RunReport>("result", { run_id: long.data.runId, wait_seconds: 1 });
check("a wait that runs out says the run is still going", peek.data.run.status === "running" && /still going, wave \d+ of 60/.test(peek.text) && peek.ms < 6_000, peek);
await agent.client.close();
check("the server ends with its client", await until(() => !alive(agent.pid), 5_000));
const next = await open();
const later = await next.call<RunReport>("result", { run_id: long.data.runId });
check("the next agent finds the run further on", later.data.run.status === "running" && later.data.run.wavesRun > peek.data.run.wavesRun, { before: peek.data.run.wavesRun, after: later.data.run.wavesRun });
const ended = await next.call<RunReport>("stop", { run_id: long.data.runId });
check("stop ends it and keeps what it promoted", ended.data.run.stopReason === "stopped-by-owner" && ended.data.promotions.length >= 1, ended);
await next.client.close();

const last = (await health())?.supervisor;
if (last) process.kill(last, "SIGTERM");
check("nothing is left running", await until(() => mine().length === 0), mine());
await finish();
