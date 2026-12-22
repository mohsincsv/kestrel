// The `kestrel` command: everything a person at a terminal or a coding agent needs to use the swarm engine without the workbench.
// Results go to stdout, progress to stderr. Exit codes: 0 done, 1 the answer is no or it failed, 2 the command was wrong, 3 still going.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkProgram } from "../swarm/program-check.js";
import { EngineClient } from "./client.js";
import { createStarter, followRun, overview, readRun, type RunChoices, saveArtifact, startRun, stopRun } from "./operations.js";
import { checkText, eventText, overviewText, reportText, startedText } from "./text.js";

class UsageError extends Error {}

interface Command {
  usage: string;
  summary: string;
  run(args: string[]): Promise<number>;
}

const print = (text: string): void => void process.stdout.write(`${text}\n`);
const progress = (text: string): void => void process.stderr.write(`${text}\n`);

function one(positionals: string[], what: string): string {
  if (positionals.length !== 1) throw new UsageError(`give ${what}`);
  return positionals[0];
}

const connect = () => EngineClient.connect(() => progress("starting the engine"));

const CHOICES = { waves: "waves", "wave-size": "waveSize", concurrency: "concurrency", cap: "runCapUsd" } as const;

function numberOf(flag: string, value: string): number {
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n) || n <= 0) throw new UsageError(`--${flag} must be a number above zero`);
  return n;
}

/** Follows a run and prints what it proved. Exits 3 when `timeoutMs` passes first, and the run goes on. */
async function follow(engine: EngineClient, runId: string, json: boolean, timeoutMs?: number): Promise<number> {
  const ctl = new AbortController();
  process.once("SIGINT", () => ctl.abort());
  await followRun(engine, runId, {
    timeoutMs,
    signal: ctl.signal,
    onEvent: (e) => {
      const line = eventText(e);
      if (line) progress(line);
    },
  });
  const report = await readRun(engine, runId);
  print(json ? JSON.stringify(report, null, 2) : reportText(report));
  if (report.run.status === "running") return 3;
  return report.run.stopReason === "error" || report.run.stopReason === "interrupted" ? 1 : 0;
}

const VERSION = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;

const COMMANDS: Record<string, Command> = {
  init: {
    usage: "kestrel init <folder>",
    summary: "Write a small working program to a new folder, to replace piece by piece with your own problem.",
    async run(args) {
      const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
      const made = createStarter(one(positionals, "a new folder for the program"));
      print([`Wrote a starter program to ${made.folder}`, ...made.files.map((f) => `  ${f}`), "Read verifier/lib.mjs, replace the parts with your own problem, then run `kestrel check` on it."].join("\n"));
      return 0;
    },
  },
  check: {
    usage: "kestrel check <folder> [--json]",
    summary: "Try a program folder without calling a model: the seed on every rung, how noisy its score is, and whether an empty candidate gets through.",
    async run(args) {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { json: { type: "boolean" } } });
      const result = await checkProgram(resolve(one(positionals, "the program folder to check")), { onStep: (step) => progress(`checking ${step}`) });
      print(values.json ? JSON.stringify(result, null, 2) : checkText(result));
      return result.ok ? 0 : 1;
    },
  },
  run: {
    usage: "kestrel run <folder|program> [--waves n] [--wave-size n] [--concurrency n] [--cap usd] [--detach] [--json]",
    summary: "Start a run and follow it to the end. The run belongs to the engine, so it goes on if this command is interrupted; --detach returns at once. --cap can lower the owner's spend limit, never raise it.",
    async run(args) {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { waves: { type: "string" }, "wave-size": { type: "string" }, concurrency: { type: "string" }, cap: { type: "string" }, detach: { type: "boolean" }, json: { type: "boolean" } },
      });
      const target = one(positionals, "a program folder or a program's id");
      const choices: RunChoices = {};
      for (const [flag, key] of Object.entries(CHOICES)) {
        const value = values[flag as keyof typeof CHOICES];
        if (value !== undefined) choices[key] = numberOf(flag, value);
      }
      const engine = await connect();
      const started = await startRun(engine, target, choices);
      if (values.detach) {
        print(values.json ? JSON.stringify({ runId: started.run.id, programId: started.program.id, capUsd: started.capUsd }, null, 2) : startedText(started));
        return 0;
      }
      progress(startedText(started));
      return follow(engine, started.run.id, values.json ?? false);
    },
  },
  wait: {
    usage: "kestrel wait <run> [--timeout seconds] [--json]",
    summary: "Follow a run that is already going and print what it proved. Exits 3 when the timeout passes and the run is still going.",
    async run(args) {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { timeout: { type: "string" }, json: { type: "boolean" } } });
      const runId = one(positionals, "a run's id");
      const timeoutMs = values.timeout === undefined ? undefined : numberOf("timeout", values.timeout) * 1000;
      return follow(await connect(), runId, values.json ?? false, timeoutMs);
    },
  },
  result: {
    usage: "kestrel result <run> [--out folder] [--json]",
    summary: "What a run proved: each promotion with the two readings behind it, the files that differ from the seed, and what it cost. --out writes the best version to a new folder.",
    async run(args) {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { out: { type: "string" }, json: { type: "boolean" } } });
      const report = await readRun(await connect(), one(positionals, "a run's id"));
      const saved = values.out === undefined ? undefined : saveArtifact(report, values.out);
      print(values.json ? JSON.stringify({ ...report, ...(saved ? { savedTo: saved } : {}) }, null, 2) : reportText(report, saved));
      return 0;
    },
  },
  status: {
    usage: "kestrel status [--json]",
    summary: "What Kestrel is set up to do: the jail, the model behind each job, today's spend against the caps, the programs and the latest runs.",
    async run(args) {
      const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
      const view = await overview(await connect());
      print(values.json ? JSON.stringify(view, null, 2) : overviewText(view));
      return 0;
    },
  },
  stop: {
    usage: "kestrel stop <run>",
    summary: "End a run. What it promoted so far stays.",
    async run(args) {
      const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
      const engine = await connect();
      const run = await stopRun(engine, one(positionals, "a run's id"));
      print(reportText(await readRun(engine, run.id)));
      return 0;
    },
  },
  mcp: {
    usage: "kestrel mcp",
    summary: "Serve the same operations as MCP tools over stdio, for a coding agent.",
    async run(args) {
      parseArgs({ args, options: {} });
      const { serveMcp } = await import("./mcp.js");
      await serveMcp(VERSION);
      return 0;
    },
  },
};

function help(): string {
  const lines = Object.values(COMMANDS).flatMap((c) => [`  ${c.usage}`, `      ${c.summary}`]);
  return ["Kestrel runs waves of agents against a verifier you write, and keeps only what measures better.", "", ...lines].join("\n");
}

async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  if (!name || name === "help" || name === "--help" || name === "-h") {
    print(help());
    return 0;
  }
  if (name === "--version") {
    print(VERSION);
    return 0;
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
  if (!command) throw new UsageError(`there is no command ${JSON.stringify(name)}. Try: ${Object.keys(COMMANDS).join(", ")}`);
  if (rest.includes("--help") || rest.includes("-h")) {
    print(`${command.usage}\n\n${command.summary}`);
    return 0;
  }
  try {
    return await command.run(rest);
  } catch (err) {
    if (err instanceof UsageError || (err as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS")) throw new UsageError(`${(err as Error).message}\nusage: ${command.usage}`);
    throw err;
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  progress(err instanceof Error ? err.message : String(err));
  process.exitCode = err instanceof UsageError ? 2 : 1;
}
