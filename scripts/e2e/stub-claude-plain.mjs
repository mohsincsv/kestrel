#!/usr/bin/env node
// A stand-in for the `claude` binary as swarm workers call it: one answer, no tools. What it does comes from the JSON file in
// STUB_CLAUDE_SCRIPT, read afresh by every call: { mode, reply }. STUB_CLAUDE_LOG gets one line per completion, and one more for each
// message after the first, which only a caller that let it run on would see.
import { appendFileSync, readdirSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("9.9.9 (Claude Code stub)");
  process.exit(0);
}
const { mode = "answer", reply = "" } = JSON.parse(readFileSync(process.env.STUB_CLAUDE_SCRIPT, "utf8"));
if (args[0] === "auth") {
  console.log(JSON.stringify({ loggedIn: mode !== "signed-out", authMethod: "claude.ai", subscriptionType: "max" }));
  process.exit(mode === "signed-out" ? 1 : 0);
}
const log = (o) => appendFileSync(process.env.STUB_CLAUDE_LOG, `${JSON.stringify(o)}\n`);
const out = (o) => process.stdout.write(`${JSON.stringify({ session_id: "stub", ...o })}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
log({ args, prompt, cwd: process.cwd(), files: readdirSync("."), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(ANTHROPIC|CLAUDE|KESTREL)/.test(k))) });

const message = (text, stop, output) => {
  out({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 100, cache_creation_input_tokens: 700, cache_read_input_tokens: 0, output_tokens: 1 } } } });
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "not part of the answer" } } });
  for (const part of text.match(/[\s\S]{1,40}/g) ?? []) out({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: part } } });
  if (stop) out({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: output } } });
};
const result = (o) => out({ type: "result", subtype: "success", is_error: false, ...o });

out({ type: "system", subtype: "init", tools: [] });
if (mode === "answer") {
  message(reply, "end_turn", 50);
  result({ result: reply, total_cost_usd: 0.0123 });
} else if (mode === "cut") {
  message(reply, "max_tokens", 256);
  await sleep(400);
  log({ again: true });
  message("only the last piece", "end_turn", 9);
  result({ result: "only the last piece", total_cost_usd: 1 });
} else if (mode === "limit") {
  out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1798000000 } });
  result({ is_error: true, result: "You've hit your limit", total_cost_usd: 0 });
  process.exitCode = 1;
} else if (mode === "signed-out") {
  result({ is_error: true, result: "Not logged in", total_cost_usd: 0 });
  process.exitCode = 1;
} else if (mode === "overloaded") {
  result({ is_error: true, result: "API Error: 529 overloaded", total_cost_usd: 0 });
  process.exitCode = 1;
} else if (mode === "hang") {
  message("partial", null, 0);
  await sleep(60_000);
} else {
  console.error("a flag it does not know");
  process.exitCode = 2;
}
