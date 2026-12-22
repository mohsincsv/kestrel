// U24: the agent worker. Part one runs in process: the session kind, the confined candidate tool, the lease and the spend meter,
// with a stand-in for the session pool. Part two runs the whole stack: real pi sessions on the bridge's pool, talking to the scripted
// fake model, driven through a program that asks for "worker": "agent".
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProgramDetail, RunDetail, SpendSummary, SwarmEvent } from "../../shared/swarm.js";
import type { SessionRecord } from "../../shared/types.js";
import { ManualClock } from "../../server/swarm/clock.js";
import { FrontierArchive } from "../../server/swarm/frontier-archive.js";
import { type ModelClient, DEFAULT_CASCADE, ModelCascade, SpendCapError, SpendLedger } from "../../server/swarm/model-cascade.js";
import { ProgramStore } from "../../server/swarm/program-store.js";
import { SandboxEscapeError, SandboxRunner } from "../../server/swarm/sandbox.js";
import { SwarmScheduler } from "../../server/swarm/scheduler.js";
import { TabuMemory } from "../../server/swarm/tabu-memory.js";
import type { Tries } from "../../server/swarm/tries.js";
import { check, finish, http, openStream, startStack } from "./harness.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const EXAMPLE = join(ROOT, "examples", "programs", "faster-dedupe");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const work = mkdtempSync(join(tmpdir(), "kestrel-u24-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
// The stack's bridge inherits this. It must never reach a session's prompt.
const SECRET = `sk-u24-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
process.env.KESTREL_U24_SECRET = SECRET;
// The engine modules below read KESTREL_HOME at import time; keep them off the real one.
process.env.KESTREL_HOME = join(work, "in-process-home");
mkdirSync(process.env.KESTREL_HOME, { recursive: true });

const { AgentWorker } = await import("../../server/swarm/agent-worker.js");
const { runCandidateAction, SessionMeter, TurnCapError, trajectoryAccess } = await import("../../server/swarm/agent-session.js");
const { activeTools, KINDS, toolsFor } = await import("../../server/bridge/kinds.js");
const { sessionModel } = await import("../../server/bridge/models.js");

console.log("== the trajectory session kind");
{
  const record: SessionRecord = { id: "traj-x", kind: "trajectory", agentId: "main", workspaceId: "swarm", cwd: work, tier: "economy", createdAt: new Date().toISOString() };
  check("a trajectory session's tools are exactly the candidate tool", JSON.stringify(toolsFor(record)) === '["candidate"]' && JSON.stringify(activeTools("trajectory")) === '["candidate"]', toolsFor(record));
  check("the kind adds no built-in tool and loads no hook", KINDS.trajectory.tools.length === 1 && KINDS.trajectory.hooks.length === 0);
  const tier = { provider: "p", id: "m", maxTokens: 32000 };
  const models = { forTier: () => tier } as never;
  check("a record's output cap lowers its model's ceiling and leaves a lower ceiling alone", sessionModel(models, { ...record, maxOutputTokens: 4096 }).maxTokens === 4096 && sessionModel({ forTier: () => ({ ...tier, maxTokens: 1000 }) } as never, { ...record, maxOutputTokens: 4096 }).maxTokens === 1000 && sessionModel(models, record).maxTokens === 32000);
}

/** For checks that are not about trying a change. */
const NO_TRIES: Tries = { check: async () => ({ kind: "unavailable" }), probe: async () => "none-left" };

const runCascade = (perRunCapUsd: number, client?: ModelClient) => {
  const clock = new ManualClock();
  const ledger = new SpendLedger(join(work, `ledger-${Math.random().toString(36).slice(2)}.jsonl`), clock);
  const unused: ModelClient = { complete: async () => { throw new Error("the agent worker never calls the model client"); } };
  const cascade = new ModelCascade({ client: client ?? unused, ledger, config: () => ({ ...DEFAULT_CASCADE, perRunCapUsd, dailyCapUsd: Math.max(perRunCapUsd, 10) }), emit: () => {} });
  cascade.beginRun("run-u24");
  return { cascade, ledger, clock };
};

console.log("== the candidate tool is confined to the execroot");
const store = new ProgramStore(join(work, "store"));
cpSync(EXAMPLE, join(work, "example"), { recursive: true });
const { meta, spec } = store.create(join(work, "example"), 0);
{
  const runner = new SandboxRunner({ denyPaths: [work], jail: "none", base: join(work, "exec") });
  const box = runner.create(store.files(meta.id, meta.seed.id));
  const { cascade } = runCascade(1);
  const handoff = { trajectoryId: "run-u24-w1-t0", objective: "o", direction: "minimize" as const, protectedPaths: ["tests"], parent: meta.seed, parentScore: 1, parentMetrics: {}, brief: { strategy: "refine" as const }, tabu: [], files: [] };
  const ctl = new AbortController();
  const access = { handoff, sandbox: box, tries: NO_TRIES, signal: ctl.signal, meter: new SessionMeter(cascade, "run-u24", 3), renew: () => true, changes: 0 };
  const wrote = runCandidateAction(access, { action: "write", path: "src/new.mjs", content: "export const n = 1;\n" });
  check("a write lands in the execroot", !wrote.isError && box.readFile("src/new.mjs").toString() === "export const n = 1;\n" && access.changes === 1, wrote);
  check("a list and a read see it", /src\/new\.mjs \(20 bytes\)/.test(runCandidateAction(access, { action: "list" }).text) && runCandidateAction(access, { action: "read", path: "src/new.mjs" }).text.includes("n = 1"));
  const dotdot = runCandidateAction(access, { action: "write", path: "../x", content: "x" });
  const absolute = runCandidateAction(access, { action: "write", path: join(work, "abs.txt"), content: "x" });
  const readOut = runCandidateAction(access, { action: "read", path: "../../etc/hosts" });
  const scratch = runCandidateAction(access, { action: "write", path: ".tmp/x", content: "x" });
  check("a .. path, an absolute path, a read outside the root and the scratch dir are all refused", [dotdot, absolute, readOut, scratch].every((r) => r.isError) && /\.\./.test(dotdot.text) && /absolute path refused/.test(absolute.text), [dotdot, absolute, readOut, scratch]);
  check("the refused writes created nothing outside the root", !existsSync(join(box.root, "..", "x")) && !existsSync(join(work, "abs.txt")) && access.changes === 1);
  symlinkSync("/etc/hosts", join(box.root, "link"));
  check("a symlink in the execroot is not followed for a read or a write", runCandidateAction(access, { action: "read", path: "link" }).isError === true && runCandidateAction(access, { action: "write", path: "link", content: "x" }).isError === true);
  const missing = runCandidateAction(access, { action: "read", path: "src/none.mjs" });
  check("a missing file's error names the relative path and not the host's", missing.isError === true && missing.text === "No such file: src/none.mjs" && !missing.text.includes(box.root), missing);
  check("a write needs content and a path", runCandidateAction(access, { action: "write", path: "a.txt" }).isError === true && runCandidateAction(access, { action: "delete" }).isError === true);
  ctl.abort(new Error("lease expired"));
  const late = runCandidateAction(access, { action: "write", path: "src/late.mjs", content: "x" });
  check("once the lease is gone every action is refused and nothing is written", late.isError === true && /lease is gone/.test(late.text) && !existsSync(join(box.root, "src/late.mjs")) && runCandidateAction(access, { action: "read", path: "src/new.mjs" }).isError === true);
  box.dispose();
  let closed = false;
  try {
    box.readFile("src/new.mjs");
  } catch (err) {
    closed = err instanceof SandboxEscapeError;
  }
  check("a disposed sandbox refuses even a session that outlived it", closed);
}

console.log("== the spend meter reserves each call and never passes a cap");
{
  const { cascade, ledger } = runCascade(0.02);
  const meter = new SessionMeter(cascade, "run-u24", 10);
  const request = JSON.stringify({ messages: ["x".repeat(8000)] });
  meter.begin(request, 4096);
  meter.end({ usage: { input: 3000, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: "toolUse" });
  const expected = (3000 * DEFAULT_CASCADE.prices.economy.inputPerMTok + 200 * DEFAULT_CASCADE.prices.economy.outputPerMTok) / 1_000_000;
  check("a settled call is recorded at its real usage, priced from the table", Math.abs(ledger.runUsd("run-u24") - expected) < 1e-12 && ledger.recent(1)[0].purpose === "explore" && ledger.recent(1)[0].inputTokens === 3000 && ledger.recent(1)[0].outputTokens === 200, ledger.recent(1));
  meter.begin(request, 4096);
  meter.end({ stopReason: "aborted" });
  check("a call that failed without reporting usage is charged its whole reservation", ledger.recent(1)[0].status === "failed" && ledger.recent(1)[0].priced === "reservation" && ledger.recent(1)[0].costUsd > 0.007, ledger.recent(1));
  let refused: unknown;
  try {
    meter.begin(request, 4096);
    meter.begin(request, 4096);
  } catch (err) {
    refused = err;
  }
  check("a call whose bound would pass the run cap is refused before it is sent", refused instanceof SpendCapError && ledger.runUsd("run-u24") <= 0.02, { refused: String(refused), spent: ledger.runUsd("run-u24") });
  let wide: unknown;
  try {
    new SessionMeter(runCascade(1).cascade, "run-u24", 3).begin(request, 32_000);
  } catch (err) {
    wide = err;
  }
  check("a model whose output ceiling is over the cascade's limit cannot be priced, so its call is refused", wide instanceof Error && /cannot be priced/.test(wide.message), String(wide));
  const capped = new SessionMeter(runCascade(1).cascade, "run-u24", 2);
  let turn: unknown;
  try {
    for (let i = 0; i < 3; i++) {
      capped.begin("{}", 100);
      capped.end({ usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: "stop" });
    }
  } catch (err) {
    turn = err;
  }
  check("the turn cap refuses the call after the last allowed one", turn instanceof TurnCapError);
  const open = new SessionMeter(cascade, "run-u24", 3);
  const spentBefore = ledger.runUsd("run-u24");
  try {
    open.begin("{}", 100);
  } catch {
    // the run is at its cap already; the call below is the one that matters
  }
  open.close();
  check("a call still open when the session closes is settled, not left reserved", ledger.runUsd("run-u24") >= spentBefore);
}

console.log("== the agent worker's lease, wall clock and release");
{
  const clock = new ManualClock();
  const { cascade, ledger } = runCascade(1);
  const runner = new SandboxRunner({ denyPaths: [work], jail: "none", base: join(work, "exec2") });
  const tabu = new TabuMemory({ direction: "minimize", ttlWaves: 3, maxEntries: 8 });
  tabu.beginWave(1);
  const events: Array<{ type: string; reason?: string }> = [];
  const archive = FrontierArchive.seed({ direction: "minimize", islands: 3, slotsPerIsland: 3, niches: [] }, { artifact: meta.seed, score: 100, metrics: {} }, () => {});
  const sched = new SwarmScheduler({ clock, archive, tabu, store, programId: meta.id, spec, islands: 3, leaseMs: 1000, maxAttempts: 2, rng: () => 0.5, emit: (e) => events.push(e as never), onRegrant: () => {} });

  const harness = (script: (id: string) => Promise<void>, status: "stopped" | "completed" = "stopped") => {
    const live = { closed: [] as string[], aborted: 0, opened: 0, id: "", access: undefined as ReturnType<typeof trajectoryAccess> };
    let wake = () => {};
    const stopped = new Promise<void>((r) => (wake = r));
    const manager = {
      record: { sessionFile: undefined },
      send: async () => void script(live.id),
      idle: async () => {
        await stopped;
        return { status, text: "" };
      },
      abort: async () => {
        live.aborted++;
        wake();
        return true;
      },
    };
    const pool = {
      get: async (record: SessionRecord) => {
        live.opened++;
        live.id = record.id;
        live.access = trajectoryAccess(record.id);
        return manager as never;
      },
      dispose: async (id: string) => void live.closed.push(id),
    };
    return { live, pool: pool as never, finish: wake };
  };

  const t = sched.claim("run-u24", 1, 0);
  const oldToken = t.lease.token;
  const h = harness(async (id) => {
    const access = trajectoryAccess(id)!;
    runCandidateAction(access, { action: "write", path: "src/early.mjs", content: "export {};\n" });
    await sleep(20);
    clock.advance(1001);
  });
  const worker = new AgentWorker({ cascade, pool: h.pool, home: join(work, "home"), clock });
  const box = runner.create(store.files(meta.id, t.parent.id));
  const outcome = await worker.run({ runId: "run-u24", handoff: sched.handoff(t), sandbox: box, tries: NO_TRIES, signal: sched.signal(t.id), renew: () => sched.renew(t.id, oldToken) !== null }).then(() => "returned", (e: Error) => e.message);
  check("an expired lease aborts the session, and the worker fails with the lease as the reason", h.live.aborted === 1 && /lease expired/.test(outcome), { outcome, aborted: h.live.aborted });
  check("the session was released: closed in the pool and detached from its sandbox", h.live.closed.length === 1 && h.live.closed[0] === h.live.id && trajectoryAccess(h.live.id) === undefined);
  check("the lease was reclaimed at a higher token", events.some((e) => e.type === "lease-expired") && (sched.get(t.id) as { lease: { token: number } }).lease.token > oldToken);
  const lateWrite = runCandidateAction(h.live.access!, { action: "write", path: "src/late.mjs", content: "x" });
  check("a write the dead session tries afterwards is refused", lateWrite.isError === true && /lease is gone/.test(lateWrite.text));
  const stale = sched.submit(t.id, oldToken, meta.seed, ["src/early.mjs"], "late");
  check("its late submission is refused as stale", !stale.ok && stale.reason === "stale-token" && events.some((e) => e.type === "submission-rejected" && e.reason === "stale-token"), stale);
  check("a model call was never made by the worker itself", ledger.runUsd("run-u24") === 0);
  box.dispose();

  const slow = harness(async () => {});
  const wallClock = new ManualClock();
  const wall = new AgentWorker({ cascade, pool: slow.pool, home: join(work, "home"), clock: wallClock, wallMs: 5000 });
  const t2 = sched.claim("run-u24", 1, 1);
  const box2 = runner.create(store.files(meta.id, t2.parent.id));
  const run2 = wall.run({ runId: "run-u24", handoff: sched.handoff(t2), sandbox: box2, tries: NO_TRIES, signal: new AbortController().signal, renew: () => true }).then(() => "returned", (e: Error) => e.message);
  await sleep(50);
  wallClock.advance(5001);
  const wallOutcome = await run2;
  check("the wall clock aborts a session that is still going and the pool lets it go", slow.live.aborted === 1 && /wall clock/.test(wallOutcome) && slow.live.closed.length === 1, wallOutcome);
  box2.dispose();

  const poor = runCascade(0.001);
  const never = harness(async () => {});
  const refused = new AgentWorker({ cascade: poor.cascade, pool: never.pool, home: join(work, "home"), clock });
  const t3 = sched.claim("run-u24", 1, 2);
  const box3 = runner.create(store.files(meta.id, t3.parent.id));
  const err = await refused.run({ runId: "run-u24", handoff: sched.handoff(t3), sandbox: box3, tries: NO_TRIES, signal: sched.signal(t3.id), renew: () => true }).then(() => null, (e: unknown) => e);
  check("a session that could not afford one call never starts: no session opens and nothing is reserved", err instanceof SpendCapError && never.live.opened === 0 && poor.ledger.runUsd("run-u24") === 0, String(err));
  box3.dispose();

  const quiet = harness(async () => {}, "completed");
  const noop = new AgentWorker({ cascade, pool: quiet.pool, home: join(work, "home"), clock });
  const t4 = sched.claim("run-u24", 1, 3);
  const box4 = runner.create(store.files(meta.id, t4.parent.id));
  const run4 = noop.run({ runId: "run-u24", handoff: sched.handoff(t4), sandbox: box4, tries: NO_TRIES, signal: sched.signal(t4.id), renew: () => true }).then(() => "returned", (e: Error) => e.message);
  await sleep(50);
  quiet.finish();
  check("a session that ends without changing a file is a failed trajectory, not an empty candidate", /without changing any file/.test(await run4) && quiet.live.closed.length === 1);
  box4.dispose();
}

console.log("== the whole stack: real pi sessions on the pool, scripted fake model");
const stack = await startStack();
const api = `${stack.api}/api/swarm`;
const typed = <T extends SwarmEvent["type"]>(type: T) => (e: unknown): e is Extract<SwarmEvent, { type: T }> => (e as SwarmEvent).type === type;

const makeProgram = (name: string, patch: Record<string, unknown>, objectiveSuffix = "") => {
  const dir = join(stack.home, `src-${name.toLowerCase().replace(/\W+/g, "-")}`);
  cpSync(EXAMPLE, dir, { recursive: true });
  const raw = JSON.parse(readFileSync(join(dir, "program.json"), "utf8"));
  writeFileSync(join(dir, "program.json"), JSON.stringify({ ...raw, name, objective: `${raw.objective}${objectiveSuffix}`, ...patch }));
  return dir;
};
const create = async (dir: string) => (await http<{ program: ProgramDetail }>("POST", `${api}/programs`, { path: dir })).body.program;
const watch = async (programId: string, settings: Record<string, unknown>, workspaceId?: string) => {
  const started = await http<{ run: { id: string } }>("POST", `${api}/programs/${programId}/runs`, { settings, ...(workspaceId ? { workspaceId } : {}) });
  const tap = await openStream(`${api}/runs/${started.body.run.id}/events`);
  await tap.next(typed("run-stopped") as never, 120_000);
  await sleep(100);
  const run = (await http<{ run: RunDetail }>("GET", `${api}/runs/${started.body.run.id}`)).body.run;
  const events = tap.events as unknown as SwarmEvent[];
  tap.close();
  return { run, events, id: started.body.run.id };
};

const bundled = await create(join(ROOT, "examples", "programs", "faster-dedupe"));
check("the bundled example stays on the patch worker", bundled.spec.worker === "patch", bundled.spec.worker);
const bad = await http<{ error: string }>("POST", `${api}/programs`, { path: makeProgram("Bad worker", { worker: "swarmy" }) });
check("a worker that is neither patch nor agent is refused with what to fix", bad.status === 400 && /worker must be "patch" or "agent"/.test(bad.body.error), bad);

const agent = await create(makeProgram("Agent dedupe", { worker: "agent", run: { waves: 1, waveSize: 4, concurrency: 2 } }));
check("a program can ask for the agent worker", agent.spec.worker === "agent", agent.spec);
const first = await watch(agent.id, {});
const seen = first.events;
const requests = stack.fakeRequests().filter((r) => r.rule === "u24-agent");
check("the run stopped after its wave", first.run.stopReason === "waves-done" && first.run.waves.length === 1 && first.run.waves[0].trajectories.length === 4, first.run.stopReason);
check("every session's tools, as the model saw them, were exactly the candidate tool", requests.length === 16 && requests.every((r) => r.tools.length === 1 && r.tools[0] === "candidate"), requests.map((r) => r.tools));
check("a session's first message is the handoff and its only user message is the one-line brief", requests.every((r) => r.userTexts.length === 1 && r.userTexts[0] === "Make the change now." && /Objective: Make dedupe/.test(r.system) && /Parent files:/.test(r.system) && /Never change these paths, the change would be rejected: tests/.test(r.system)));
check("no session had a chat log: no assistant turn before the session's own tool calls", requests.filter((r) => r.messages.filter((m) => m.role === "tool").length === 0).every((r) => !r.messages.some((m) => m.role === "assistant")));
const submitted = seen.filter(typed("trajectory-submitted"));
const same = submitted.filter((e) => /-t[02]$/.test(e.trajectoryId)).map((e) => ({ paths: e.changedPaths.join(), t: first.run.waves[0].trajectories.find((t) => t.id === e.trajectoryId)! }));
const dropped = same.filter(({ t }) => t.status === "pruned" && t.reason === "duplicate");
const judged = same.filter(({ t }) => seen.some((e) => e.type === "rung-passed" && e.trajectoryId === t.id));
check("two sessions wrote the same file: each became a candidate with exactly that path, one went to the gate and passed, the other was dropped as a duplicate", same.length === 2 && same.every((x) => x.paths === "src/dedupe.mjs") && judged.length === 1 && dropped.length === 1 && judged[0].t.id !== dropped[0].t.id, same.map((x) => [x.paths, x.t.status]));
check("the candidate was promoted to the frontier", first.run.promotions >= 1 && first.run.bestScore < first.run.startScore && seen.some((e) => e.type === "promoted"), { promotions: first.run.promotions });
const headView = await http<{ files: Array<{ path: string; text?: string }> }>("GET", `${api}/programs/${agent.id}/artifacts/${(await http<{ program: ProgramDetail }>("GET", `${api}/programs/${agent.id}`)).body.program.frontier!.head.artifact.id}`);
check("the head holds the agent's file", /new Set/.test(headView.body.files.find((f) => f.path === "src/dedupe.mjs")?.text ?? ""));
const toolResults = (idx: number) => {
  const last = requests.filter((r) => new RegExp(`Trajectory: \\S+-w1-t${idx}\\b`).test(r.system)).at(-1);
  return (last?.messages ?? []).filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
};
const t0 = toolResults(0);
check("a session ran its own code against its copy and read what it printed", /^Finished in \d+ ms\.\nOutput:\n\[1,2\]$/.test(t0[2] ?? ""), t0[2]);
check("a session scored its change on the first rung beside its parent, and was not told more", /^Passed the first rung\. It scores [\d.]+, and the parent scores [\d.]+ on the same rung\. Lower is better\. This is a quick check/.test(t0[4] ?? ""), t0[4]);
check("neither reply names a host path", t0.every((x) => !x.includes(stack.home) && !x.includes(tmpdir()) && !x.includes("/Users/")), t0);
const cost0 = first.run.waves[0].trajectories.find((t) => t.index === 0)!.cost!;
check("the record counts both, and the log shows the check", cost0.checks === 1 && cost0.probes === 1 && seen.some((e) => e.type === "self-check" && e.trajectoryId.endsWith("-t0") && e.pass), cost0);
const t1 = toolResults(1);
check("a write to ../x and a write to an absolute path were refused inside the session", /\.\./.test(t1[0] ?? "") && /absolute path refused/.test(t1[1] ?? "") && !existsSync("/tmp/u24-absolute.txt"), t1);
check("a write to a protected verifier path was rejected at submission as tampering", seen.some((e) => e.type === "submission-rejected" && e.trajectoryId.endsWith("-t1") && e.reason === "verifier-tamper"), seen.filter((e) => e.type === "submission-rejected"));
const t2 = toolResults(2);
check("deleting a file that is not there is an error that names no host path", /^No such file: src\/missing\.mjs$/.test(t2[0] ?? "") && t2.every((x) => !x.includes(stack.home) && !x.includes(tmpdir())), t2);
check("a candidate that broke ordering was pruned at rung 0, like a patch worker's", seen.some((e) => e.type === "rung-failed" && e.rung === 0 && e.trajectoryId.endsWith("-t3")));

const everything = JSON.stringify(requests.map((r) => ({ system: r.system, messages: r.messages, tools: r.toolSpecs })));
const holdoutFiles = readdirSync(join(EXAMPLE, "holdout")).map((f) => readFileSync(join(EXAMPLE, "holdout", f), "utf8"));
const holdoutNames = holdoutFiles.flatMap((text) => (JSON.parse(text) as Array<{ name: string }>).map((c) => c.name));
const verifierText = readdirSync(join(EXAMPLE, "verifier")).filter((f) => f.endsWith(".mjs")).map((f) => readFileSync(join(EXAMPLE, "verifier", f), "utf8"));
check("a session's system prompt is the handoff and nothing pi added: no working folder, no docs", requests.every((r) => r.system.startsWith("You are a Kestrel swarm worker. #kestrel-swarm agent") && !/<cwd>|<docs>|<tools>/.test(r.system)));
check("no secret environment value reached a session's prompt", !everything.includes(SECRET) && !everything.includes("KESTREL_U24_SECRET") && !everything.includes(stack.home));
check("no holdout text and no verifier line reached a session's prompt", holdoutNames.length >= 5 && holdoutNames.every((n) => !everything.includes(n)) && verifierText.every((t) => t.split("\n").filter((l) => l.trim().length > 30).every((l) => !everything.includes(JSON.stringify(l.trim()).slice(1, -1)))));

const spendView = (await http<{ spend: SpendSummary; ledger: Array<{ runId: string; purpose: string; tier: string; costUsd: number; status: string; inputTokens: number; outputTokens: number }> }>("GET", `${api}/cascade`)).body;
const mine = spendView.ledger.filter((l) => l.runId === first.id);
const spent = spendView.spend.runs.find((r) => r.runId === first.id)!;
const perCall = (10 * 0.3 + 5 * 1.2) / 1_000_000;
check("the ledger recorded one line per model call, at the table price for the usage pi reported", spent.calls === 16 && mine.length > 0 && mine.every((l) => l.purpose === "explore" && l.tier === "economy" && l.status === "ok" && l.inputTokens === 10 && l.outputTokens === 5 && Math.abs(l.costUsd - perCall) < 1e-12) && Math.abs(spent.usd - 16 * perCall) < 1e-12, { spent, sample: mine[0] });
check("the run's spend equals the ledger's", first.run.spendUsd === spent.usd);

const leftSessions = existsSync(join(stack.home, "sessions", "swarm")) ? readdirSync(join(stack.home, "sessions", "swarm")).filter((f) => f.endsWith(".jsonl")) : [];
const leftProjections = existsSync(join(stack.home, "projections")) ? readdirSync(join(stack.home, "projections")).filter((f) => f.startsWith("traj-")) : [];
check("each session was released: no session file, no projection, nothing left in the pool", leftSessions.length === 0 && leftProjections.length === 0, { leftSessions, leftProjections });

console.log("== spend caps and leases through the stack");
const cfg = (await http<{ config: Record<string, number> }>("GET", `${api}/cascade`)).body.config;
const before = stack.fakeRequests().length;
await http("PUT", `${api}/cascade`, { config: { ...cfg, perRunCapUsd: 0.002, dailyCapUsd: 25 } });
const capped = await create(makeProgram("Agent capped", { worker: "agent", run: { waves: 2, waveSize: 2, concurrency: 2 } }));
const cappedRun = await watch(capped.id, {});
const after = stack.fakeRequests().length;
const cappedSpend = (await http<{ spend: SpendSummary }>("GET", `${api}/cascade`)).body.spend.runs.find((r) => r.runId === cappedRun.id);
check("a session that would pass the run cap never starts: the model got no request and the ledger holds nothing", after === before && (cappedSpend?.usd ?? 0) === 0 && (cappedSpend?.calls ?? 0) === 0, { before, after, cappedSpend });
check("and the run stops for the cap", cappedRun.run.stopReason === "spend-cap", cappedRun.run.stopReason);
await http("PUT", `${api}/cascade`, { config: { ...cfg, dailyCapUsd: 25 } });

await http("PUT", `${api}/cascade`, { config: { ...cfg, maxOutputTokens: 4096, perRunCapUsd: 0.01, dailyCapUsd: 25 } });
const overlap = await create(makeProgram("Agent overlap", { worker: "agent", run: { waves: 1, waveSize: 3, concurrency: 3 } }, " #u24-hold"));
const overlapRun = await watch(overlap.id, {});
const sent = stack.fakeRequests().filter((r) => r.rule === "u24-agent-hold");
const overlapSpend = (await http<{ spend: SpendSummary }>("GET", `${api}/cascade`)).body.spend.runs.find((r) => r.runId === overlapRun.id)!;
const refusedTrajectories = overlapRun.run.waves[0].trajectories.filter((t) => t.status === "failed" && /cap/.test(t.error ?? ""));
check("sessions that were open when a second call's bound would pass the run cap were stopped before sending it: one request reached the model", sent.length === 1 && refusedTrajectories.length >= 2, { sent: sent.length, statuses: overlapRun.run.waves[0].trajectories.map((t) => [t.status, (t as { error?: string }).error]) });
check("the run's spend stayed under its cap and the run stopped for it", overlapSpend.usd <= 0.01 && overlapRun.run.stopReason === "spend-cap", { usd: overlapSpend.usd, stop: overlapRun.run.stopReason });
await http("PUT", `${api}/cascade`, { config: { ...cfg, dailyCapUsd: 25 } });

const slowProgram = await create(makeProgram("Agent slow", { worker: "agent", run: { waves: 1, waveSize: 1, concurrency: 1, leaseMs: 1000, maxAttempts: 1 } }, " #u24-slow"));
const started = Date.now();
const slow = await watch(slowProgram.id, {});
const elapsed = Date.now() - started;
check("the slow run got as far as its wave", slow.run.waves.length === 1, { stop: slow.run.stopReason, detail: slow.run.stopDetail, events: slow.events });
const slowRequests = stack.fakeRequests().filter((r) => r.rule === "u24-agent-slow");
check("an expired lease aborted the session mid-reply: the lease expired, the trajectory was abandoned, the run ended well before the reply would have", slow.events.some((e) => e.type === "lease-expired") && slow.run.waves[0].trajectories[0].status === "abandoned" && elapsed < 5500 && slowRequests.length === 1, { elapsed, status: slow.run.waves[0].trajectories[0].status });
check("nothing was submitted from the expired session", !slow.events.some((e) => e.type === "trajectory-submitted"));

await finish();
