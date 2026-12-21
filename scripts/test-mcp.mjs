// Spawns the Kestrel MCP server over stdio and exercises every tool.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kestrel-mcp-"));
const home = path.join(tmp, "home");
const ws = path.join(tmp, "ws");
fs.mkdirSync(ws, { recursive: true });

const calls = [];
const stub = http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    calls.push({ url: req.url, body: JSON.parse(b || "{}") });
    if (req.url === "/api/ext/fail") { res.writeHead(500); return res.end("boom"); }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, goal: { objective: "x", status: "active" } }));
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const api = `http://127.0.0.1:${stub.address().port}`;

const makeClient = async (apiUrl) => {
  const transport = new StdioClientTransport({
    command: path.join(root, "node_modules/.bin/tsx"),
    args: [path.join(root, "server/extensions/kestrel-mcp.ts")],
    env: { ...process.env, KESTREL_API: apiUrl, KESTREL_CHAT_ID: "chat-1", KESTREL_WORKSPACE: ws, KESTREL_HOME: home },
    stderr: "ignore",
  });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(transport);
  return c;
};
const client = await makeClient(api);
const text = (r) => r.content[0].text;
const call = (name, args) => client.callTool({ name, arguments: args });
const summary = [];
const step = (name, r, note) => summary.push(`${name}${r?.isError ? " [error]" : ""}: ${note ?? text(r).split("\n")[0]}`);

try {
  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ["ask_user", "board", "goal", "memory", "notify", "workspace_init"]);
  summary.push(`tools: ${tools.join(", ")}`);

  // memory
  let r = await call("memory", { action: "write", tier: "profile", fact: "Prefers metric units" });
  assert.ok(!r.isError); step("memory write profile", r);
  r = await call("memory", { action: "write", tier: "profile", fact: "Prefers metric units" });
  assert.match(text(r), /Already remembered/); step("memory write dup", r);
  await call("memory", { action: "write", fact: "Advisor reviews the pilot first" });
  await call("memory", { action: "write", tier: "log", fact: "Started the pilot design" });
  assert.equal(fs.readFileSync(path.join(home, "memory/profile.md"), "utf8"), "- Prefers metric units\n");
  assert.match(fs.readFileSync(path.join(home, "memory/notes.md"), "utf8"), /^- Advisor reviews the pilot first\n$/);
  const logFiles = fs.readdirSync(path.join(home, "memory/log"));
  assert.match(fs.readFileSync(path.join(home, "memory/log", logFiles[0]), "utf8"), /^- \d\d:\d\d Started the pilot design\n$/);
  r = await call("memory", { action: "recall", query: "PILOT" });
  assert.equal(text(r).split("\n").length, 2); step("memory recall", r, `${text(r).split("\n").length} hits`);
  r = await call("memory", { action: "forget", fact: "Advisor reviews pilot" });
  assert.ok(r.isError); assert.match(text(r), /Close matches/); step("memory forget (inexact)", r);
  r = await call("memory", { action: "forget", fact: "Advisor reviews the pilot first" });
  assert.ok(!r.isError); step("memory forget", r);
  assert.ok(!fs.readFileSync(path.join(home, "memory/notes.md"), "utf8").includes("Advisor"));

  // board / workspace_init
  r = await call("board", { action: "read" });
  assert.match(text(r), /workspace_init/); step("board read (none)", r);
  r = await call("workspace_init", { template: "research" });
  assert.ok(fs.existsSync(path.join(ws, ".kestrel/registry/sources.md")));
  assert.ok(fs.existsSync(path.join(ws, ".kestrel/runs/README.md"))); step("workspace_init research", r, text(r).split("\n")[1]);
  fs.appendFileSync(path.join(ws, ".kestrel/MISSION.md"), "\nOWNER EDIT\n");
  r = await call("workspace_init", { template: "research" });
  assert.match(text(r), /Created: \(none\)/);
  assert.match(fs.readFileSync(path.join(ws, ".kestrel/MISSION.md"), "utf8"), /OWNER EDIT/); step("workspace_init again", r, "no overwrite");
  r = await call("workspace_init", { template: "product" });
  assert.ok(fs.existsSync(path.join(ws, ".kestrel/PRODUCT.md")));
  assert.match(text(r), /BOARD\.md/); // BOARD already existed
  r = await call("board", { action: "update", section: "Findings", items: ["A: see runs/1"], mode: "replace" });
  r = await call("board", { action: "update", section: "Findings", items: ["B: see runs/2"], mode: "append" });
  r = await call("board", { action: "update", section: "Brand New", items: ["x"] });
  const board = fs.readFileSync(path.join(ws, ".kestrel/BOARD.md"), "utf8");
  assert.match(board, /## Findings\n- A: see runs\/1\n- B: see runs\/2\n\n## Dead ends/);
  assert.match(board, /## Working on/); assert.match(board, /## Open questions/);
  assert.match(board, /## Brand New\n- x\n$/);
  r = await call("board", { action: "read" });
  assert.match(text(r), /^# Board/); step("board update/read", r, "replace, append, new section ok");

  // HTTP-backed
  r = await call("goal", { op: "set", objective: "Ship the pilot" });
  assert.ok(!r.isError); assert.match(text(r), /"ok": true/); step("goal set", r, "json pretty-printed");
  assert.deepEqual(calls.at(-1), { url: "/api/ext/goal", body: { chatId: "chat-1", op: "set", objective: "Ship the pilot" } });
  r = await call("ask_user", { question: "Pick one", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }], allowCustom: true, helpText: "I suggest A" });
  assert.match(text(r), /End your turn now/);
  assert.deepEqual(calls.at(-1), { url: "/api/ext/question", body: { chatId: "chat-1", question: "Pick one", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }], allowCustom: true, helpText: "I suggest A" } });
  step("ask_user", r);
  r = await call("ask_user", { question: "q", options: [] });
  assert.ok(r.isError); step("ask_user (0 options)", r, "rejected by schema");
  r = await call("notify", { title: "Done", body: "Run finished" });
  assert.deepEqual(calls.at(-1), { url: "/api/ext/notify", body: { chatId: "chat-1", title: "Done", body: "Run finished" } });
  step("notify", r);

  // network failure
  await client.close();
  const dead = await makeClient("http://127.0.0.1:1");
  r = await dead.callTool({ name: "notify", arguments: { title: "x" } });
  assert.ok(r.isError); assert.match(text(r), /Could not reach Kestrel/); step("notify (unreachable)", r);
  await dead.close();

  console.log("PASS\n" + summary.map((s) => "  " + s).join("\n"));
} catch (e) {
  console.error("FAIL:", e);
  console.error(summary.join("\n"));
  process.exitCode = 1;
} finally {
  stub.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
