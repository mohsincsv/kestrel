// A stand-in for the `claude` binary in end-to-end checks; the real one is never run. It answers `--version` and
// `auth status`, and for `-p` it plays a scripted model in Claude Code's stream-json, starting Kestrel's tool server from
// the --mcp-config file and calling its tools over stdio as Claude Code does. Each prompt line is one step:
//   #cc-tool <name> <json args>          call a kestrel-mcp tool (shown as mcp__kestrel__<name>) and stream its result
//   #cc-agent <agent> <seconds> <title>  a Task call to that subagent, with one nested Read, finishing after <seconds>
// Anything else becomes the reply's text. STUB_CLAUDE_LOG gets one JSON line per run: the flags, prompt files and tools.
import { appendFileSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("9.9.9 (Claude Code stub)");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "tester@example.com", orgName: "Tester", subscriptionType: "max" }));
  process.exit(0);
}
if (!args.includes("-p")) {
  console.error(`stub claude: unsupported call: ${args.join(" ")}`);
  process.exit(2);
}

const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (obj) => process.stdout.write(`${JSON.stringify({ session_id: "stub-session", ...obj })}\n`);

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;

const server = JSON.parse(readFileSync(flag("--mcp-config"), "utf8")).mcpServers.kestrel;
const transport = new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...server.env }, stderr: "ignore" });
const client = new Client({ name: "claude-stub", version: "0" });
process.on("SIGTERM", () => void client.close().finally(() => process.exit(143)));
await client.connect(transport);
const tools = (await client.listTools()).tools;

if (process.env.STUB_CLAUDE_LOG) {
  appendFileSync(
    process.env.STUB_CLAUDE_LOG,
    `${JSON.stringify({
      args,
      prompt,
      system: readFileSync(flag("--append-system-prompt-file"), "utf8"),
      agents: JSON.parse(readFileSync(flag("--agents"), "utf8")),
      mcpEnv: server.env,
      tools: tools.map((t) => t.name),
    })}\n`,
  );
}

out({ type: "system", subtype: "init", model: flag("--model"), permissionMode: "auto", tools: ["Read", "Bash", "Task", ...tools.map((t) => `mcp__kestrel__${t.name}`)], mcp_servers: [{ name: "kestrel", status: "connected" }] });

let index = 0;
let ids = 0;
const streamText = (text, parent = null) => {
  const i = index++;
  out({ type: "stream_event", parent_tool_use_id: parent, event: { type: "content_block_start", index: i, content_block: { type: "text", text: "" } } });
  out({ type: "stream_event", parent_tool_use_id: parent, event: { type: "content_block_delta", index: i, delta: { type: "text_delta", text } } });
};
const callTool = (name, input, parent = null) => {
  const id = `toolu_stub_${++ids}`;
  const i = index++;
  out({ type: "stream_event", parent_tool_use_id: parent, event: { type: "content_block_start", index: i, content_block: { type: "tool_use", id, name, input: {} } } });
  out({ type: "stream_event", parent_tool_use_id: parent, event: { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } } });
  out({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name, input }] } });
  return id;
};
const toolResult = (id, text, isError = false, parent = null) =>
  out({ type: "user", parent_tool_use_id: parent, message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }], is_error: isError }] } });

const said = [];
for (const line of prompt.split("\n")) {
  const tool = /^#cc-tool (\S+) (.*)$/.exec(line.trim());
  const agent = /^#cc-agent (\S+) (\d+(?:\.\d+)?) (.+)$/.exec(line.trim());
  if (tool) {
    const input = JSON.parse(tool[2]);
    const id = callTool(`mcp__kestrel__${tool[1]}`, input);
    const r = await client.callTool({ name: tool[1], arguments: input });
    toolResult(id, r.content.map((c) => c.text).join("\n"), Boolean(r.isError));
  } else if (agent) {
    const [, who, seconds, title] = agent;
    const id = callTool("Task", { description: title, prompt: `${title}. Report back in two lines.`, subagent_type: who });
    const read = callTool("Read", { file_path: "notes.md" }, id);
    toolResult(read, "the notes", false, id);
    streamText(`${who} is working`, id);
    await sleep(Number(seconds) * 1000);
    toolResult(id, `AGENT-REPORT-${who}: ${title} looks fine.`);
  } else if (line.trim()) {
    said.push(line.trim());
  }
}
const reply = said.join(" ") || "Done.";
streamText(reply);
out({ type: "result", subtype: "success", is_error: false, result: reply, duration_ms: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
await client.close();
process.exit(0);
