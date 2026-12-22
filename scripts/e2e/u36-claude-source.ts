// U36: runs on the owner's Claude subscription. A stand-in plays the `claude` binary; the real one is never run. First the client on its
// own: what it sends, and what it makes of each way a call can end. Then whole runs through the engine a user starts, with the models
// set to come from Claude Code.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CascadeConfig, CascadeView, ProgramSummary, RunDetail } from "../../shared/swarm.js";
import { ClaudeCodeClient } from "../../server/swarm/claude-code-client.js";
import { DEFAULT_CASCADE, ModelCallError, ModelUnavailableError, type ModelReply } from "../../server/swarm/model-cascade.js";
import { check, finish, PORTS } from "./harness.js";
import { alive, home, kestrel, mine, tmp, until } from "./headless.js";
import { patchOf, writeNumbersProgram } from "./swarm-fixture.js";

const STUB = fileURLToPath(new URL("./stub-claude-plain.mjs", import.meta.url));
const script = join(tmp, "claude.json");
const logFile = join(tmp, "claude.log");
Object.assign(process.env, { STUB_CLAUDE_SCRIPT: script, STUB_CLAUDE_LOG: logFile, KESTREL_CLAUDE_BIN: STUB, ANTHROPIC_API_KEY: "a-key-of-mine", CLAUDECODE: "1", CLAUDE_CONFIG_DIR: join(tmp, "claude-config") });
const play = (mode: string, reply = "") => writeFileSync(script, JSON.stringify({ mode, reply }));
interface Call {
  args: string[];
  prompt: string;
  cwd: string;
  files: string[];
  env: Record<string, string>;
  again?: true;
}
const calls = (): Call[] => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Call) : []);
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

console.log("== one call");
const client = () => new ClaudeCodeClient({ binary: () => STUB, rates: (model) => (model === "claude-haiku-5-5" ? { input: 1, output: 10 } : null) });
const failure = (p: Promise<ModelReply>): Promise<ModelCallError> => p.then(() => { throw new Error("it answered"); }, (e: ModelCallError) => e);
const ask = (c: ClaudeCodeClient, signal?: AbortSignal) => c.complete("claude-haiku-5-5", { prompt: "the whole prompt", maxTokens: 256, signal });
const long = patchOf("solve.mjs", "line\n".repeat(60));

play("answer", long);
const claude = client();
await claude.refresh();
const answered = await ask(claude);
const [sent] = calls();
const flag = (name: string) => sent.args[sent.args.indexOf(name) + 1];
check("the whole answer comes back, without the thinking", answered.text === long && answered.model === "claude-haiku-5-5", answered);
check("the cost is the one Claude Code counted", near(answered.costUsd, 0.0123) && answered.inputTokens === 800 && answered.outputTokens === 50, answered);
check("the prompt goes in on stdin and never on the command line", sent.prompt === "the whole prompt" && !sent.args.includes("the whole prompt"), sent.args);
check("the call has no tools, no settings and no MCP servers, and leaves no session", flag("--tools") === "" && flag("--setting-sources") === "" && ["--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--system-prompt"].every((f) => sent.args.includes(f)), sent.args);
check("a key in Kestrel's environment is not passed on, so the owner's sign-in answers", JSON.stringify(Object.keys(sent.env).sort()) === JSON.stringify(["CLAUDE_CODE_MAX_OUTPUT_TOKENS", "CLAUDE_CONFIG_DIR"]) && sent.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS === "256", sent.env);
check("it stands in an empty folder that is gone afterwards", sent.files.length === 0 && !existsSync(sent.cwd), sent);

play("cut", long);
const cut = await ask(claude);
await new Promise((r) => setTimeout(r, 600));
check("an answer that hits the limit ends there, and what was written is kept", cut.text === long && cut.outputTokens === 256, cut);
check("it is not asked to carry on", !calls().some((c) => c.again));
check("a cut answer is priced from the list, cache writes at twice the input price", near(cut.costUsd, (100 * 1 + 700 * 2 + 256 * 10) / 1e6), cut);

play("limit");
const limited = await failure(ask(claude));
check("a plan at its limit says so and when it resets, and costs nothing", limited instanceof ModelUnavailableError && /plan's limit is reached\. It resets at \w{3}/.test(limited.message) && limited.partial?.costUsd === 0, limited.message);
play("overloaded");
const busy = await failure(ask(claude));
check("a passing failure is an ordinary failed call", busy instanceof ModelCallError && !(busy instanceof ModelUnavailableError) && /529 overloaded/.test(busy.message), busy.message);
play("broken");
const broken = await failure(ask(claude));
check("a binary that gives no answer is quoted, and costs nothing", /a flag it does not know/.test(broken.message) && broken.partial?.costUsd === 0, broken.message);
check("it is offered while it is signed in, for models that have a price", claude.offers("claude-haiku-5-5") && !claude.offers("claude-nobody"));
play("signed-out");
const out = await failure(ask(claude));
check("a signed-out Claude Code says where to sign in, and is no longer offered", out instanceof ModelUnavailableError && /signed out/.test(out.message) && !claude.offers("claude-haiku-5-5"), out.message);

play("hang");
const ctl = new AbortController();
const before = calls().length;
const hanging = failure(ask(client(), ctl.signal));
await until(() => calls().length > before);
await new Promise((r) => setTimeout(r, 200));
ctl.abort();
const stopped = await hanging;
check("an aborted call ends its process, and reports no usage so it is charged in full", /aborted/.test(stopped.message) && stopped.partial === undefined && !existsSync(calls().at(-1)!.cwd), stopped.message);
const missing = await failure(new ClaudeCodeClient({ binary: () => null, rates: () => null }).complete("claude-haiku-5-5", { prompt: "x", maxTokens: 256 }));
check("no Claude Code at all is a model that is not there", missing instanceof ModelUnavailableError && /not installed/.test(missing.message), missing.message);

console.log("== runs");
play("answer", patchOf("c.txt", "10"));
mkdirSync(join(home, "swarm"), { recursive: true });
const api = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const res = await fetch(`http://127.0.0.1:${PORTS.bridge}/api/swarm${path}`, { method, headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: (await res.json()) as T };
};
const create = async (name: string, spec: Record<string, unknown> = {}) => (await api<{ program: ProgramSummary }>("POST", "/programs", { path: writeNumbersProgram(join(tmp, name), spec) })).body.program.id;
const run = async (id: string, settings: Record<string, number>) => {
  const started = await api<{ run: RunDetail; error?: string }>("POST", `/programs/${id}/runs`, { settings });
  if (started.status !== 202) return { error: started.body.error, status: started.status };
  let detail: RunDetail | undefined;
  await until(async () => (detail = (await api<{ run: RunDetail }>("GET", `/runs/${started.body.run.id}`)).body.run).status === "stopped", 60_000);
  return { detail: detail!, status: 202 };
};
await kestrel(["status"]);
const plain = (await api<CascadeView>("GET", "/cascade")).body;
check("the source is connected models until the owner says otherwise", plain.config.source === "connected" && plain.tiers?.economy.provider === "fake", plain.tiers);
const config: CascadeConfig = { ...DEFAULT_CASCADE, source: "claude-code" };
const bad = await api<{ error: string }>("PUT", "/cascade", { config: { ...config, source: "somewhere" } });
check("another source is refused", bad.status === 400 && /source must be connected or claude-code/.test(bad.body.error), bad);
const view = (await api<CascadeView>("PUT", "/cascade", { config })).body;
check("with the subscription on, every tier names a Claude model and none is missing", JSON.stringify(Object.values(view.tiers!).map((t) => `${t.provider}/${t.model}`)) === JSON.stringify(["claude-code/claude-haiku-5-5", "claude-code/claude-sonnet-5-5", "claude-code/claude-opus-5-5"]) && view.missing.length === 0, view);
const said = await kestrel(["status"]);
check("the status command says so too", /explore on claude-code\/claude-haiku-5-5/.test(said.out), said.out);

const numbers = await create("numbers");
const good = await run(numbers, { waves: 1, waveSize: 2, concurrency: 1 });
const ledger = (await api<CascadeView>("GET", "/cascade")).body.ledger;
check("a run's workers are answered by Claude Code, and their work is promoted", good.detail?.stopReason === "waves-done" && good.detail.promotions === 1 && good.detail.bestScore === 10, good);
check("the ledger names the model and what the call came to", ledger.length === 2 && ledger.every((l) => l.model === "claude-haiku-5-5" && near(l.costUsd, 0.0123) && l.reservedUsd > l.costUsd && l.priced === "provider"), ledger);
check("the model was the one asked for", calls().at(-1)!.args.includes("claude-haiku-5-5") && /#kestrel-swarm explore/.test(calls().at(-1)!.prompt));

play("limit");
const count = calls().length;
const spent = (await api<CascadeView>("GET", "/cascade")).body.spend.dayUsd;
const over = await run(numbers, { waves: 6, waveSize: 4, concurrency: 1 });
check("a run that meets the plan's limit ends in that wave and says why", over.detail?.stopReason === "model-unavailable" && /plan's limit is reached/.test(over.detail.stopDetail ?? "") && over.detail.wavesRun === 1, over);
check("no worker after the first one asked again, and nothing was charged", calls().length - count === 1 && near((await api<CascadeView>("GET", "/cascade")).body.spend.dayUsd, spent), calls().length - count);
const shown = await kestrel(["result", over.detail!.id]);
check("the result command explains it", /could not be reached/.test(shown.out), shown.out);

const agent = await run(await create("agents", { worker: "agent" }), { waves: 1 });
check("a program that wants agent workers is refused with the way out", agent.status === 409 && /cannot run on a Claude subscription/.test(agent.error ?? ""), agent);

play("signed-out");
await run(numbers, { waves: 1, waveSize: 1 });
const refused = await run(numbers, { waves: 1 });
check("once it is known to be signed out, no run starts and the way back is named", refused.status === 409 && /not signed in/.test(refused.error ?? "") && /Settings, Providers/.test(refused.error ?? ""), refused);
check("the view lists what is missing", (await api<CascadeView>("GET", "/cascade")).body.missing.join() === "claude-code/claude-haiku-5-5");
play("answer", patchOf("c.txt", "20"));
await new Promise((r) => setTimeout(r, 5_200));
check("signing in again is noticed", (await run(numbers, { waves: 1, waveSize: 1 })).detail?.promotions === 1);
check("nothing Claude Code left behind is still running", !mine().some((row) => row.command.includes("swarm-claude") && alive(row.pid)));

finish();
