// U5b: the python tool and rlm.ask through the public API against real kernels: a cell's answer reaching the
// chat, one kernel per chat, the output store read from Python, the bridge's /internal/rlm route and its guard,
// timeouts, abort, and no kernel left behind after a chat is deleted or the bridge stops.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { KERNEL_SCRIPT } from "../../server/bridge/kernel-manager.js";
import type { ChatSession, StreamEvent } from "../../shared/types.js";
import { check, finish, http, makeWorkspace, openStream, PORTS, startStack, type StreamTap } from "./harness.js";

type Ev<T extends StreamEvent["type"]> = Extract<StreamEvent, { type: T }>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const kernelPids = () =>
  (spawnSync("pgrep", ["-f", KERNEL_SCRIPT], { encoding: "utf8" }).stdout ?? "").split("\n").filter(Boolean).map(Number);
const alive = (pid: number) => kernelPids().includes(pid);
async function eventually(cond: () => boolean, ms = 5000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (cond()) return true;
    await sleep(100);
  }
  return cond();
}
const bridgeListenerPid = () => Number(execFileSync("lsof", ["-nP", `-iTCP:${PORTS.bridge}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).trim().split("\n")[0]);

const NEEDLES = Array.from({ length: 400 }, (_, i) => `row ${i}${i % 40 === 0 ? " NEEDLE" : ""}`.padEnd(60, ".")).join("\n");

// The harness kills only its own process groups; a kernel that a failed check left wedged would outlive it.
process.on("exit", () => {
  for (const pid of kernelPids()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // exited between pgrep and the kill
    }
  }
});

const stack = await startStack();
const api = (path: string) => `${stack.api}${path}`;
const wsDir = makeWorkspace({ "big.txt": `${NEEDLES}\n` });
const wsId: string = (await http("POST", api("/api/workspaces"), { path: wsDir })).body.workspace.id;

interface Chat {
  id: string;
  tap: StreamTap;
}

async function newChat(): Promise<Chat> {
  const id = (await http<{ chat: ChatSession }>("POST", api(`/api/workspaces/${wsId}/chats`), {})).body.chat.id;
  return { id, tap: await openStream(api(`/api/chats/${id}/stream`)) };
}

const getChat = async (chat: Chat) => (await http<{ chat: ChatSession }>("GET", api(`/api/chats/${chat.id}`))).body.chat;

function nextFrom<E extends StreamEvent>(chat: Chat, from: number, pred: (e: StreamEvent) => e is E, timeoutMs = 30_000): Promise<E> {
  return chat.tap.next((e): e is E => chat.tap.events.indexOf(e) >= from && pred(e), timeoutMs) as Promise<E>;
}

async function send(chat: Chat, prompt: string): Promise<number> {
  const from = chat.tap.events.length;
  const sent = await http("POST", api(`/api/chats/${chat.id}/messages`), { prompt });
  if (sent.status !== 202) throw new Error(`send "${prompt.slice(0, 60)}" failed: ${JSON.stringify(sent)}`);
  return from;
}

/** Runs one prompt to the end of its run and returns the python tool's result plus the reply row the chat stored. */
async function turn(chat: Chat, prompt: string, timeoutMs = 30_000) {
  const from = await send(chat, prompt);
  const end = await nextFrom(chat, from, (e): e is Ev<"run_end"> => e.type === "run_end", timeoutMs);
  const events = chat.tap.events.slice(from, chat.tap.events.indexOf(end) + 1);
  const call = events.find((e): e is Ev<"tool_use_complete"> => e.type === "tool_use_complete");
  const result = events.find((e): e is Ev<"tool_result"> => e.type === "tool_result" && e.id === call?.id);
  const reply = (await getChat(chat)).messages.filter((m) => m.role === "assistant").at(-1);
  return { end, call, output: result?.output ?? "", isError: result?.isError, reply: reply?.text ?? "" };
}

const py = (chat: Chat, code: string, timeoutS?: number) => turn(chat, `#py ${timeoutS ? `timeout=${timeoutS} ` : ""}${code}`, 60_000);
/** The cell's own output: the result minus its status line. */
const body = (output: string) => output.slice(output.indexOf("\n") + 1);

async function rlmPost(token: string | undefined, prompt = "#echo direct"): Promise<{ status: number; error?: string }> {
  const res = await fetch(`http://127.0.0.1:${PORTS.bridge}/internal/rlm`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { "X-Kernel-Token": token } : {}) },
    body: JSON.stringify({ prompt }),
  });
  return { status: res.status, ...((await res.json()) as { error?: string }) };
}

check("no kernel process runs before the first python call", kernelPids().length === 0, kernelPids());

// ---- a cell runs and its answer reaches the chat ----

const a = await newChat();
const first = await py(a, 'print("hello from python")\n6 * 7');
check("the python tool returns the cell output under a status line", first.output === "status: success · cell 1\nhello from python\n42\n" && first.isError === false, first.output);
check("the model's answer carries the cell output into the chat", first.reply.includes("hello from python\n42"), first.reply);
const offered = stack.fakeRequests().find((r) => r.userTexts.at(-1)?.startsWith("#py print"));
check("the lead is offered the python tool", Boolean(offered?.tools.includes("python")), offered?.tools);
const entries = readFileSync((await getChat(a)).sessionFile!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const saved = entries.find((e) => e.message?.role === "toolResult" && e.message.toolName === "python");
check("the pi session file stores the result with its status in details", saved?.message.details?.status === "success" && saved.message.details.executionCount === 1, saved?.message);
check("the first call started one kernel", kernelPids().length === 1, kernelPids());

const cwd = await py(a, `import os\nos.path.realpath(os.getcwd()) == ${JSON.stringify(realpathSync(wsDir))}`);
check("the kernel's working directory is the workspace", body(cwd.output) === "True\n", cwd.output);

// ---- state persists within a chat, and each chat has its own kernel ----

await py(a, "x = 41\npid = os.getpid()");
const again = await py(a, "x + 1, pid == os.getpid(), pid");
const pidA = Number(/(\d+)\)\n$/.exec(again.output)?.[1]);
check("variables persist across calls in the same chat, in the same process", /^\(42, True, \d+\)\n$/.test(body(again.output)) && alive(pidA), again.output);

const b = await newChat();
const other = await py(b, "import os\n'x' in globals(), os.getpid()");
const pidB = Number(/(\d+)\)\n$/.exec(other.output)?.[1]);
check("a second chat gets its own kernel with a fresh namespace", body(other.output).startsWith("(False, ") && pidB !== pidA && alive(pidA) && alive(pidB), { other: other.output, pidA, live: kernelPids() });

// ---- the output store, read from Python ----

const read = await turn(a, "#read big.txt");
const savedId = /\[Saved as outputs\["(out_[0-9a-f]{20})"\]/.exec(read.output)?.[1];
check("a large read result is saved by the output store", Boolean(savedId), read.output.slice(-200));
const opened = await py(a, `o = outputs["${savedId}"]\no.tool, o.grep("NEEDLE")`);
check("Python opens the saved result through outputs[...]", body(opened.output) === "('read', 10)\n", opened.output);

const loud = await py(a, 'print("y" * 20000)');
check("a large cell result passes through the output store with its status line in the preview", loud.output.startsWith("status: success · cell ") && /\[Saved as outputs\["out_[0-9a-f]{20}"\] · python · /.test(loud.output), loud.output.slice(0, 80) + loud.output.slice(-120));
const reread = await py(a, "o = outputs.recent(1)[0]\no.tool, o.text.count('y')");
check("the saved cell output is readable from the next cell", body(reread.output) === "('python', 20000)\n", reread.output);

// ---- rlm.ask through the bridge ----

const asked = await py(a, 'rlm.ask("#echo forty two")');
check("rlm.ask returns the economy model's completion", body(asked.output) === "'echo: forty two'\n", asked.output);
const oneShot = stack.fakeRequests().find((r) => r.userTexts.length === 1 && r.userTexts[0] === "#echo forty two");
check("rlm.ask is a one-shot completion with no chat history, system prompt or tools", oneShot?.messages.length === 1 && oneShot.tools.length === 0 && oneShot.system === "", oneShot);

const failed = await py(a, 'rlm.ask("#fail-once")');
check("a model error reaches the cell as an RLMError naming the bridge's 502", failed.output.includes("RLMError: rlm.ask failed: the bridge answered 502: the economy model failed"), failed.output.slice(0, 300));

check("/internal/rlm refuses a request without a kernel token", (await rlmPost(undefined)).status === 401);
const junk = await rlmPost("not-a-token");
check("/internal/rlm refuses an unknown kernel token with 401", junk.status === 401 && junk.error === "unknown kernel token", junk);
const tokenCell = await py(a, 'os.environ["KESTREL_KERNEL_TOKEN"]');
const token = /'([0-9a-f]{48})'/.exec(tokenCell.output)?.[1];
const idle = await rlmPost(token);
check("a real kernel token is refused while no cell runs", Boolean(token) && idle.status === 409, idle);

const c = await newChat();
const RAW = [
  "import json, urllib.request, urllib.error",
  "def raw(prompt):",
  '    req = urllib.request.Request(os.environ["KESTREL_BRIDGE_URL"] + "/internal/rlm", data=json.dumps({"prompt": prompt}).encode(), headers={"Content-Type": "application/json", "X-Kernel-Token": os.environ["KESTREL_KERNEL_TOKEN"]}, method="POST")',
  "    try:",
  "        with urllib.request.urlopen(req) as r:",
  "            return r.status",
  "    except urllib.error.HTTPError as e:",
  "        return e.code",
].join("\n");
const perCell = await py(c, `import os\n${RAW}\ncodes = [raw(f"q{i}") for i in range(41)]\ncodes.count(200), codes[-1]`);
check("posting past the kernel's counter, the 41st ask in one cell gets 429 from the bridge", body(perCell.output) === "(40, 429)\n", perCell.output);
const minute2 = await py(c, '[raw(f"m{i}") for i in range(40)].count(200)');
const minute3 = await py(c, '[raw(f"n{i}") for i in range(40)].count(200)');
const over = await py(c, 'rlm.ask("#echo one too many")');
check(
  "after 120 asks in a minute the bridge refuses the next one, even though the kernel counted none",
  body(minute2.output) === "40\n" && body(minute3.output) === "40\n" && over.output.includes("RLMError") && over.output.includes("429") && over.output.includes("120 calls in the last minute"),
  { minute2: minute2.output, minute3: minute3.output, over: over.output.slice(0, 300) },
);

// ---- timeout and abort ----

let t0 = Date.now();
const timedOut = await py(a, "while True:\n    pass", 1);
check(
  "a runaway cell returns timeout after about its timeout",
  timedOut.output.startsWith("status: timeout · cell ") && timedOut.output.includes("stopped after 1 s · variables set before the stop are kept") && timedOut.isError === true && Date.now() - t0 < 8000,
  { output: timedOut.output, ms: Date.now() - t0 },
);
const afterTimeout = await py(a, "x, pid == os.getpid()");
check("the next cell still works, in the same kernel with its variables", body(afterTimeout.output) === "(41, True)\n", afterTimeout.output);

const from = await send(a, "#py timeout=120 import time\nfor i in range(1200):\n    time.sleep(0.1)");
await nextFrom(a, from, (e): e is Ev<"tool_use_complete"> => e.type === "tool_use_complete" && e.name === "python");
await sleep(700);
t0 = Date.now();
await http("POST", api(`/api/chats/${a.id}/abort`));
const aborted = await nextFrom(a, from, (e): e is Ev<"run_end"> => e.type === "run_end");
check("abort ends the run while the cell is still running", aborted.aborted === true && Date.now() - t0 < 4000, { aborted, ms: Date.now() - t0 });
const afterAbort = await py(a, "x, 0 < i < 100, pid == os.getpid()");
check("abort interrupted the cell midway and kept the kernel and its variables", body(afterAbort.output) === "(41, True, True)\n", afterAbort.output);

// ---- no kernel outlives its chat or the bridge ----

await http("DELETE", api(`/api/chats/${b.id}`));
check("deleting a chat stops its kernel", await eventually(() => !alive(pidB), 3000), { pidB, live: kernelPids() });
check("other chats keep their kernels", alive(pidA), { pidA, live: kernelPids() });

// sum() over a huge range holds the GIL in C, so the kernel can neither take an interrupt nor notice its stdin closing.
const wedged = "#py timeout=120 sum(range(10**12))";
const wedgedFrom = await send(a, wedged);
await nextFrom(a, wedgedFrom, (e): e is Ev<"tool_use_complete"> => e.type === "tool_use_complete" && e.name === "python");
await sleep(300);
process.kill(bridgeListenerPid(), "SIGTERM");
check("SIGTERM to the bridge process alone kills even a wedged kernel before the bridge exits", await eventually(() => kernelPids().length === 0, 5000), kernelPids());
await stack.restartBridge();

a.tap = await openStream(api(`/api/chats/${a.id}/stream`));
const fresh = await py(a, "import os\n'x' in globals(), os.getpid()");
const pidAfter = Number(/(\d+)\)\n$/.exec(fresh.output)?.[1]);
check("after a restart the chat's next call starts a fresh kernel", body(fresh.output).startsWith("(False, ") && pidAfter !== pidA && alive(pidAfter), fresh.output);

const killedFrom = await send(a, wedged);
await nextFrom(a, killedFrom, (e): e is Ev<"tool_use_complete"> => e.type === "tool_use_complete" && e.name === "python");
await sleep(300);
process.kill(bridgeListenerPid(), "SIGKILL");
await sleep(1500);
check("a wedged kernel outlives a bridge that was killed outright", alive(pidAfter), { pidAfter, live: kernelPids() });
await stack.restartBridge();
const pidDir = join(stack.home, "kernels");
check(
  "the restarted bridge kills that orphan and clears its pid file",
  (await eventually(() => kernelPids().length === 0, 3000)) && existsSync(pidDir) && readdirSync(pidDir).length === 0,
  { live: kernelPids(), files: existsSync(pidDir) ? readdirSync(pidDir) : null },
);

await finish();
