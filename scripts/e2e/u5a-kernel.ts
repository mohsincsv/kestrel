// U5a: the Python kernel through KernelManager, with a stub bridge serving /internal/rlm on a random loopback port.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KERNEL_SCRIPT, type KernelFrame, KernelManager, type KernelResult } from "../../server/bridge/kernel-manager.js";
import { check, finish } from "./harness.js";

const root = mkdtempSync(join(tmpdir(), "kestrel-u5a-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const pidDir = join(root, "pids");
const stateDir = (sid: string) => join(root, "sessions", sid, ".kernel-state");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (r: KernelResult) => r.content.map((c) => c.text).join("");
const kernelPids = () =>
  (spawnSync("pgrep", ["-f", KERNEL_SCRIPT], { encoding: "utf8" }).stdout ?? "").split("\n").filter(Boolean).map(Number);
const rssKb = (pid: number) => Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim());

const asks: Array<{ token: string | undefined; prompt: string }> = [];
let manager: KernelManager;
const stub = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const token = req.headers["x-kernel-token"] as string | undefined;
    const reply = (status: number, payload: object) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
    if (req.method !== "POST" || req.url !== "/internal/rlm") return reply(404, { error: "not found" });
    if (!manager.sessionForToken(token)) return reply(401, { error: "unknown kernel token" });
    const { prompt } = JSON.parse(body);
    asks.push({ token, prompt });
    reply(200, { text: `echo:${prompt}` });
  });
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
const bridgeUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

check("no kernel processes before the run", kernelPids().length === 0, kernelPids());

manager = new KernelManager({
  bridgeUrl,
  pidDir,
  session: (sid) => ({ stateDir: stateDir(sid), env: sid === "rate" ? { KESTREL_RLM_MAX_PER_MINUTE: "3" } : undefined }),
  log: () => {},
});
const run = (code: string, timeoutMs = 10_000, sid = "s1", onFrame?: (f: KernelFrame) => void) => manager.execute(sid, code, timeoutMs, onFrame);

const first = await run("x = 41");
const pid = manager.pidOf("s1")!;
check("first execution lazily starts a kernel and succeeds", first.status === "success" && first.executionCount === 1 && pid > 0, first);
console.log(`kernel RSS after startup: ${rssKb(pid)} KB (${(rssKb(pid) / 1024).toFixed(1)} MB), pid ${pid}`);

const echo = await run("x + 1");
check("namespace persists and a trailing expression echoes its repr", echo.status === "success" && text(echo) === "42\n" && echo.executionCount === 2, echo);
const quiet = await run("y = [1, 2]\ny;");
check("a trailing semicolon suppresses the echo", quiet.status === "success" && text(quiet) === "", quiet);
const asyncEcho = await run("import asyncio\nawait asyncio.sleep(0.01)\nx * 2");
check("top-level await runs and echoes", text(asyncEcho) === "82\n", asyncEcho);

const frames: Array<{ f: KernelFrame; at: number }> = [];
const streamed = await run(
  "import sys, os, time\nprint('out-1')\nsys.stderr.write('err-1\\n')\ntime.sleep(0.3)\nos.system('echo from-subprocess')\nprint('out-2')",
  10_000,
  "s1",
  (f) => frames.push({ f, at: Date.now() }),
);
const streams = frames.map((x) => x.f).filter((f): f is Extract<KernelFrame, { type: "stream" }> => f.type === "stream");
const resultAt = frames.find((x) => x.f.type === "result")!.at;
const firstOutAt = frames.find((x) => x.f.type === "stream")!.at;
check("frames open with started and close with result", frames[0]?.f.type === "started" && frames.at(-1)?.f.type === "result", frames.map((x) => x.f.type));
check("stdout and stderr arrive as named stream frames", streams.some((s) => s.name === "stdout" && s.text.includes("out-1")) && streams.some((s) => s.name === "stderr" && s.text.includes("err-1")), streams);
check("subprocess output written to fd 1 is captured", streams.some((s) => s.text.includes("from-subprocess")), streams);
check("output streams while the cell runs, not only at the end", resultAt - firstOutAt >= 250, { resultAt, firstOutAt });
check("result content holds the whole output in order", /out-1[\s\S]*from-subprocess[\s\S]*out-2/.test(text(streamed)) && text(streamed).includes("err-1"), text(streamed));

const failed = await run("def f():\n    return 1/0\nf()");
check("an exception returns status error with ename and evalue", failed.status === "error" && failed.error?.ename === "ZeroDivisionError" && failed.error.evalue === "division by zero", failed);
check(
  "the traceback shows the cell's source lines and no kernel frames",
  text(failed).includes('File "<cell-') && text(failed).includes("return 1/0") && !text(failed).includes("kestrel_kernel"),
  text(failed),
);
const syntax = await run("def g(:");
check("a syntax error returns status error", syntax.status === "error" && syntax.error?.ename === "SyntaxError", syntax);

let t0 = Date.now();
const timedOut = await run("while True:\n    pass", 1000);
check("a runaway loop returns status timeout after about the timeout", timedOut.status === "timeout" && Date.now() - t0 < 4000 && !timedOut.resetRequired, { timedOut, ms: Date.now() - t0 });
const survived = await run("x");
check("the kernel survives a timeout with its namespace", text(survived) === "41\n" && manager.pidOf("s1") === pid, { survived, pid: manager.pidOf("s1") });

t0 = Date.now();
const long = run("import time\nfor i in range(1000):\n    time.sleep(0.1)\n    done = i");
const queued = run("x + 100");
await sleep(400);
manager.interrupt("s1");
const [cancelled, queuedResult] = await Promise.all([long, queued]);
check("interrupt cancels a long loop quickly", cancelled.status === "cancelled" && !cancelled.resetRequired && Date.now() - t0 < 2500, { cancelled, ms: Date.now() - t0 });
check("interrupt also cancels the queued execution without running it", queuedResult.status === "cancelled" && queuedResult.executionCount === null, queuedResult);
const afterInterrupt = await run("0 < done < 1000, x");
check("the kernel survives an interrupt with its namespace", text(afterInterrupt) === "(True, 41)\n" && manager.pidOf("s1") === pid, afterInterrupt);

const outDir = join(stateDir("s1"), "outputs");
const idA = "out_" + "a".repeat(20);
const idB = "out_" + "b".repeat(20);
const bigLines = Array.from({ length: 500 }, (_, i) => `line ${i}${i % 50 === 0 ? " MATCH" : ""}`).join("\n") + "\n";
writeFileSync(join(outDir, `${idA}.json`), JSON.stringify({ id: idA, tool: "bash", input: { command: "seq 500" }, session_id: "s1", created_at: "2026-11-22T10:00:00Z" }));
writeFileSync(join(outDir, `${idA}.txt`), bigLines);
const jsonl = '{"n": 1}\n{"n": 2}\nnot json\n{"n": 3}\n';
writeFileSync(join(outDir, `${idB}.json`), JSON.stringify({ id: idB, tool: "web_fetch", input: { url: "https://example.com/Data" }, session_id: "s1", created_at: "2026-11-22T11:00:00Z" }));
writeFileSync(join(outDir, `${idB}.txt`), jsonl);
writeFileSync(join(outDir, "out_short.json"), "{}");

const probe = async (name: string, expr: string, expected: string) => {
  const actual = text(await run(expr)).trimEnd();
  check(name, actual === expected, actual);
};
const a = `outputs["${idA}"]`;
await probe("outputs lists only well-formed saved results", "len(outputs), sorted(outputs)", `(2, ['${idA}', '${idB}'])`);
await probe(".head(n) returns the first n lines", `${a}.head(2)`, "'line 0 MATCH\\nline 1'");
await probe(".tail(n) returns the last n lines", `${a}.tail(2)`, "'line 498\\nline 499'");
await probe(".grep(pattern) counts matches by default", `${a}.grep("MATCH")`, "10");
await probe(".grep(count_only=False, limit=) lists matching lines", `${a}.grep(r"MATCH$", count_only=False, limit=2)`, "['line 0 MATCH', 'line 50 MATCH']");
await probe(".slice(a, b) returns a Text with the same helpers", `s = ${a}.slice(0, 12); (str(s), s.head(1))`, "('line 0 MATCH', 'line 0 MATCH')");
await probe(".chunks(size) covers the payload exactly", `c = list(${a}.chunks(1000)); (len(c), sum(len(x) for x in c) == len(${a}.text))`, `(${Math.ceil(bigLines.length / 1000)}, True)`);
await probe(".json_lines() parses JSON rows and skips the rest", `[r["n"] for r in outputs["${idB}"].json_lines()]`, "[1, 2, 3]");
await probe("outputs.recent(n) is newest first", "[o.id for o in outputs.recent(1)]", `['${idB}']`);
await probe("outputs.find(tool=) filters by tool", '[o.id for o in outputs.find(tool="bash")]', `['${idA}']`);
await probe("outputs.find(input_contains=) matches the input case-insensitively", '[o.id for o in outputs.find(input_contains="example.com/data")]', `['${idB}']`);
const missing = await run('outputs["out_' + "c".repeat(20) + '"]');
check("an unknown output id raises KeyError", missing.status === "error" && missing.error?.ename === "KeyError", missing);
const readOnly = await run(`outputs["${idA}"] = 1`);
check("outputs is read-only", readOnly.status === "error" && readOnly.error?.ename === "TypeError", readOnly);

await run('board["fn"] = lambda: 1\nboard["notes"] = {"seen": 1}\nboard["notes"]["seen"] = 2');
const boardFile = join(stateDir("s1"), "board.json");
const onDisk = existsSync(boardFile) ? JSON.parse(readFileSync(boardFile, "utf8")) : null;
check("board persists JSON values to board.json, nested edits included, and skips the rest", onDisk?.items?.notes?.seen === 2 && !("fn" in (onDisk?.items ?? {})), onDisk);
await manager.dispose("s1");
check("dispose stops the kernel process", !kernelPids().includes(pid), kernelPids());
const restored = await run('board["notes"], "x" in globals()');
check("board survives a kernel restart while the namespace does not", text(restored) === "({'seen': 2}, False)\n" && manager.pidOf("s1") !== pid, restored);

const asked = await run('rlm.ask("hello")');
const s1Token = asks.at(-1)?.token;
check("rlm.ask reaches the bridge and returns its text", text(asked) === "'echo:hello'\n" && asks.at(-1)?.prompt === "hello", { asked, asks });
check("rlm.ask sends this session's kernel token", manager.sessionForToken(s1Token) === "s1" && s1Token?.length === 48, s1Token);
const capped = await run(
  "got, err = [], None\ntry:\n    for i in range(41):\n        got.append(rlm.ask(f'q{i}'))\nexcept Exception as e:\n    err = e\nlen(got), type(err).__name__, str(err)",
);
check("the 41st rlm.ask in one execution raises RLMBudgetError", /^\(40, 'RLMBudgetError', 'rlm.ask limit reached: 40 calls/.test(text(capped)), text(capped));
check("the bridge saw exactly 40 of those asks", asks.filter((x) => /^q\d+$/.test(x.prompt)).length === 40, asks.length);
const nextCell = await run('rlm.ask("again")');
check("the per-execution budget resets on the next execution", text(nextCell) === "'echo:again'\n", nextCell);
const badToken = await run('import os\ngood = os.environ["KESTREL_KERNEL_TOKEN"]\nos.environ["KESTREL_KERNEL_TOKEN"] = "wrong"\ntry:\n    rlm.ask("x")\nfinally:\n    os.environ["KESTREL_KERNEL_TOKEN"] = good');
check("a rejected token surfaces the bridge's status and reason", badToken.error?.ename === "RLMError" && badToken.error.evalue.includes("401") && badToken.error.evalue.includes("unknown kernel token"), badToken.error);
const unreachable = await run('import os\nurl = os.environ["KESTREL_BRIDGE_URL"]\nos.environ["KESTREL_BRIDGE_URL"] = "http://127.0.0.1:9"\ntry:\n    rlm.ask("x")\nfinally:\n    os.environ["KESTREL_BRIDGE_URL"] = url');
check("an unreachable bridge raises a clear RLMError", unreachable.error?.ename === "RLMError" && unreachable.error.evalue.includes("cannot reach the Kestrel bridge"), unreachable.error);
const rate = await run("out = []\ntry:\n    for i in range(5):\n        out.append(rlm.ask(f'r{i}'))\nexcept Exception as e:\n    out.append(str(e))\nout[-1]", 10_000, "rate");
check("the per-minute cap stops asks past the configured limit", text(rate).includes("rlm.ask rate limit reached: 3 calls in the last minute"), text(rate));

const stubbornPid = manager.pidOf("s1");
t0 = Date.now();
const stubborn = run("import time\nwhile True:\n    try:\n        time.sleep(0.05)\n    except KeyboardInterrupt:\n        pass", 30_000);
await sleep(300);
manager.interrupt("s1");
const reset = await stubborn;
check("an interrupt that never settles reports resetRequired after the 5 s grace", reset.status === "cancelled" && reset.resetRequired && Date.now() - t0 < 9000, { reset, ms: Date.now() - t0 });
const fresh = await run('"x" in globals(), board["notes"]');
check("the next execution gets a fresh kernel, board intact", text(fresh) === "(False, {'seen': 2})\n" && manager.pidOf("s1") !== stubbornPid, { fresh, before: stubbornPid, now: manager.pidOf("s1") });

await manager.disposeAll();
check("disposeAll leaves no kernel processes", kernelPids().length === 0, kernelPids());

const idle = new KernelManager({ bridgeUrl, pidDir, idleMs: 400, session: (sid) => ({ stateDir: stateDir(sid) }), log: () => {} });
await idle.execute("idle", "1", 5000);
const idlePid = idle.pidOf("idle")!;
await sleep(1200);
check("an idle kernel shuts itself down", !kernelPids().includes(idlePid) && idle.pidOf("idle") === undefined, { idlePid, live: kernelPids() });
const woke = await idle.execute("idle", "2 + 2", 5000);
check("the next execution after idle shutdown starts a new kernel", text(woke) === "4\n", woke);

const orphanPid = idle.pidOf("idle")!;
const deadOwner = spawnSync("true").pid!;
const pidFile = join(pidDir, `${orphanPid}.json`);
writeFileSync(pidFile, JSON.stringify({ ...JSON.parse(readFileSync(pidFile, "utf8")), ownerPid: deadOwner }));
new KernelManager({ bridgeUrl, pidDir, session: (sid) => ({ stateDir: stateDir(sid) }), log: () => {} });
await sleep(200);
check("a new manager sweeps kernels whose owner is gone", !kernelPids().includes(orphanPid) && !existsSync(pidFile), { orphanPid, live: kernelPids() });
await idle.disposeAll();

const sharedDir = join(root, "shared-ws", ".kernel-state");
const shared = new KernelManager({ bridgeUrl, pidDir, session: () => ({ stateDir: sharedDir }), log: () => {} });
const inWs = (sid: string, code: string) => shared.execute(sid, code, 10_000);
const sharedFile = () => JSON.parse(readFileSync(join(sharedDir, "board.json"), "utf8")).items as Record<string, unknown>;
await inWs("A", 'board["a"] = 1');
await inWs("B", 'board["b"] = 2');
check("two kernels of one workspace keep each other's board keys", sharedFile().a === 1 && sharedFile().b === 2, sharedFile());
check("a kernel sees another kernel's board writes at its next cell", text(await inWs("A", 'board.get("b")')) === "2\n");
await inWs("B", 'del board["a"]');
check("a delete in one kernel reaches the other", text(await inWs("A", '"a" in board')) === "False\n" && !("a" in sharedFile()), sharedFile());
await inWs("A", 'board["list"] = [1]');
await inWs("A", 'board["list"].append(2)');
check("an in-place edit is shared once its cell ends", text(await inWs("B", 'board["list"]')) === "[1, 2]\n", sharedFile());
await Promise.all([inWs("A", 'for i in range(40): board[f"A{i}"] = i'), inWs("B", 'for i in range(40): board[f"B{i}"] = i')]);
const keys = Object.keys(sharedFile());
check("concurrent writers lose no keys", Array.from({ length: 40 }, (_, i) => [`A${i}`, `B${i}`]).flat().every((k) => keys.includes(k)), keys.length);
await shared.disposeAll();

await new Promise<void>((r) => stub.close(() => r()));
check("no kernel processes remain at the end", kernelPids().length === 0, kernelPids());
await finish();
