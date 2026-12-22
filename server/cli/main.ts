// The `kestrel` command: everything a person at a terminal or a coding agent needs to use the swarm engine without the workbench.
// Results go to stdout, progress to stderr. Exit codes: 0 done, 1 the answer is no, 2 the command was wrong.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkProgram } from "../swarm/program-check.js";
import { checkText } from "./text.js";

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

const COMMANDS: Record<string, Command> = {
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
