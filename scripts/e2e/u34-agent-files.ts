// U34: the two files a coding agent reads before it has used Kestrel, `skills/kestrel/SKILL.md` and the site's `llms.txt`. They are
// instructions, so everything they name has to exist: commands, flags, MCP tools, files, and links into this repository.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MAX_ARTIFACT_BYTES, MAX_ARTIFACT_FILES } from "../../server/swarm/program-store.js";
import { check, finish } from "./harness.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const KESTREL = join(ROOT, "bin/kestrel.mjs");
const help = spawnSync(process.execPath, [KESTREL], { encoding: "utf8" }).stdout;
/** Each command's usage line, by name. */
const usage = new Map([...help.matchAll(/^ {2}(kestrel (\w+).*)$/gm)].map((m) => [m[2], m[1]]));

console.log("== the skill");
const skill = read("skills/kestrel/SKILL.md");
const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(skill) ?? [];
const field = (name: string) => new RegExp(`^${name}: (.+)$`, "m").exec(front ?? "")?.[1] ?? "";
check("its front matter keeps to the Agent Skills format", field("name") === basename(dirname("skills/kestrel/SKILL.md")) && field("description").length > 0 && field("description").length <= 1024 && field("compatibility").length <= 500 && body.split("\n").length < 500, { name: field("name"), description: field("description").length });

const files = [["SKILL.md", skill], ["docs/command-line.md", read("docs/command-line.md")]] as const;
for (const [name, text] of files) {
  const said = [...text.matchAll(/(?:^|`)kestrel (\w+)([^`\n]*)/gm)].map((m) => ({ command: m[1], flags: m[2].match(/--[a-z-]+/g) ?? [] }));
  const wrong = said.filter((c) => !usage.has(c.command) || c.flags.some((f) => !usage.get(c.command)!.includes(f)));
  check(`every command and flag in ${name} exists`, said.length >= 6 && wrong.length === 0, wrong);
}
check("the limits it states are the engine's", skill.includes(`up to ${MAX_ARTIFACT_FILES.toLocaleString("en-US")} files and ${MAX_ARTIFACT_BYTES / 1024 / 1024} MB`));
const template = readdirSync(join(ROOT, "examples/template"), { recursive: true }) as string[];
check("the files it points at are in the starter", ["verifier/lib.mjs"].every((f) => skill.includes(f) && template.includes(f)) && ["seed", "holdout"].every((f) => skill.includes(`\`${f}/\``) && template.includes(f)));

const client = new Client({ name: "u34", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [KESTREL, "mcp"], stderr: "ignore" }));
const { tools } = await client.listTools();
await client.close();
const twins = tools.map((t) => t.name).filter((t) => !usage.has(t));
check("every MCP tool is a command of the same name, as it says", twins.length === 0, twins);
check("and the tool it names for waiting takes that argument", "wait_seconds" in (tools.find((t) => t.name === "result")!.inputSchema.properties ?? {}));

console.log("== llms.txt");
const llms = read("site/public/llms.txt");
check("it opens with a title and a one-paragraph summary", /^# Kestrel\n\n> [^\n]+\n\n/.test(llms));
const links = [...llms.matchAll(/^- \[[^\]]+\]\((\S+)\)/gm)].map((m) => m[1]);
const local = links.map((url) => /^https:\/\/(?:raw\.githubusercontent\.com\/mohsincsv\/kestrel\/main|github\.com\/mohsincsv\/kestrel\/tree\/main)\/(.+)$/.exec(url)?.[1]);
check("every link leads to a file or folder in this repository", links.length >= 6 && local.every((path) => path !== undefined && existsSync(join(ROOT, path))), links.filter((_, i) => !local[i] || !existsSync(join(ROOT, local[i]!))));

await finish();
