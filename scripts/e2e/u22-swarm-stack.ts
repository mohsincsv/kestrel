// U22: the swarm engine through the whole stack. kestrel-api proxies /api/swarm to the bridge, the bridge runs the engine, and the
// worker's model is the scripted fake. Everything is checked over HTTP and the live event stream.
import { cpSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProgramDetail, RunDetail, RunSummary, SpendSummary, SwarmEvent } from "../../shared/swarm.js";
import type { Channel, ChatSession, ConversationMessage, StreamEvent, Workspace } from "../../shared/types.js";
import { check, finish, http, makeWorkspace, openStream, startStack } from "./harness.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const stack = await startStack();
const api = `${stack.api}/api/swarm`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const typed = <T extends SwarmEvent["type"]>(type: T) => (e: unknown): e is Extract<SwarmEvent, { type: T }> => (e as SwarmEvent).type === type;

const source = join(stack.home, "program-src");
cpSync(join(ROOT, "examples", "programs", "faster-dedupe"), source, { recursive: true });

const examples = await http<{ examples: Array<{ id: string; name: string; path: string }> }>("GET", `${api}/examples`);
check("the bundled example is listed with a path a program can be created from", examples.body.examples.some((e) => e.id === "faster-dedupe" && e.name === "Faster dedupe" && e.path === join(ROOT, "examples", "programs", "faster-dedupe")), examples.body);
const none = await http<{ programs: unknown[] }>("GET", `${api}/programs`);
check("no programs at first", none.status === 200 && none.body.programs.length === 0, none);
const bad = await http("POST", `${api}/programs`, { path: "relative/dir" });
check("a program path must be absolute", bad.status === 400, bad);
const created = await http<{ program: ProgramDetail }>("POST", `${api}/programs`, { path: source });
const program = created.body.program;
check("a program is created from a folder", created.status === 201 && program.id === "faster-dedupe" && program.direction === "minimize" && program.frontier === null && program.spec.rungs.length === 3, created);
const got = await http<{ program: ProgramDetail }>("GET", `${api}/programs/${program.id}`);
check("a program is readable by id and listed", got.status === 200 && got.body.program.seed.id === program.seed.id && (await http<{ programs: unknown[] }>("GET", `${api}/programs`)).body.programs.length === 1);
check("an unknown program is a 404", (await http("GET", `${api}/programs/nope`)).status === 404);
const seedView = await http<{ files: Array<{ path: string; text?: string }> }>("GET", `${api}/programs/${program.id}/artifacts/${program.seed.id}`);
check("the seed artifact's files can be read", seedView.status === 200 && seedView.body.files.some((f) => f.path === "src/dedupe.mjs" && /indexOf/.test(f.text ?? "")), seedView);
check("an artifact id that is not a hash is refused", (await http("GET", `${api}/programs/${program.id}/artifacts/not-a-hash`)).status === 404);

const before = await http<{ config: { dailyCapUsd: number; perRunCapUsd: number }; tiers: Record<string, { provider: string }>; spend: SpendSummary; jail: string }>("GET", `${api}/cascade`);
check("the cascade endpoint shows rules, the tier to model mapping and spend", before.status === 200 && before.body.tiers.economy.provider === "fake" && before.body.spend.dayUsd === 0 && before.body.config.perRunCapUsd > 0 && ["sandbox-exec", "bwrap", "none"].includes(before.body.jail), before);

const badRun = await http("POST", `${api}/programs/${program.id}/runs`, { settings: { waveSize: 0, nonsense: 1 } });
check("a run with bad settings is refused with what to fix", badRun.status === 400 && /waveSize/.test(badRun.body.error) && /nonsense/.test(badRun.body.error), badRun);

const ws = (await http<{ workspace: Workspace }>("POST", `${stack.api}/api/workspaces`, { path: makeWorkspace({ "notes.txt": "x\n" }) })).body.workspace;
const badOrigin = await http("POST", `${api}/programs/${program.id}/runs`, { workspaceId: 7 });
check("a workspaceId that is not a string is refused", badOrigin.status === 400, badOrigin);
const started = await http<{ run: RunSummary }>("POST", `${api}/programs/${program.id}/runs`, { settings: { waves: 2, waveSize: 4, concurrency: 2 }, workspaceId: ws.id });
const runId = started.body.run.id;
check("a run starts", started.status === 202 && started.body.run.status === "running" && /^run-[0-9a-f]{8}$/.test(runId), started);
check("a second run on the same program is a conflict", (await http("POST", `${api}/programs/${program.id}/runs`, {})).status === 409);

const tap = await openStream(`${api}/runs/${runId}/events`);
const any = (pred: (e: SwarmEvent) => boolean, ms = 60_000) => tap.next(pred as never, ms) as unknown as Promise<SwarmEvent>;
const first = await any(typed("run-started"));
check("the stream replays from the first event", first.seq === 1 && first.type === "run-started");
const promoted = (await any(typed("promoted"))) as Extract<SwarmEvent, { type: "promoted" }>;
check("a promotion arrives on the stream with the new epoch", promoted.epoch >= 2 && promoted.score < promoted.previousScore, promoted);
const stopped = (await any(typed("run-stopped"))) as Extract<SwarmEvent, { type: "run-stopped" }>;
check("the run stops with waves-done", stopped.reason === "waves-done", stopped);
await sleep(100);
const types = new Set(tap.events.map((e) => (e as unknown as SwarmEvent).type));
check("the stream carried leases, submissions, rungs, queueing, merging, spend and wave stats", ["trajectory-leased", "trajectory-submitted", "rung-passed", "rung-failed", "queued", "merged", "spend", "wave-started", "wave-ended"].every((t) => types.has(t as never)), [...types]);
const seen = tap.events as unknown as SwarmEvent[];
check("a protected-path edit was rejected as verifier-tamper", seen.some((e) => e.type === "submission-rejected" && e.reason === "verifier-tamper"));
check("a candidate that broke ordering was pruned at rung 0", seen.some((e) => e.type === "rung-failed" && e.rung === 0));
check("event sequence numbers run 1..n without gaps", seen.every((e, i) => e.seq === i + 1));

const run = (await http<{ run: RunDetail }>("GET", `${api}/runs/${runId}`)).body.run;
check("the run detail has settled waves with typed trajectories", run.status === "stopped" && run.stopReason === "waves-done" && run.waves.length === 2 && run.waves.every((w) => w.trajectories.length === 4 && w.stats), run.waves.map((w) => w.trajectories.map((t) => t.status)));
check("at least one promotion raised the epoch and improved the score", run.promotions >= 1 && run.epoch >= 2 && run.bestScore < run.startScore, { epoch: run.epoch, best: run.bestScore, start: run.startScore });
const listed = await http<{ runs: RunSummary[] }>("GET", `${api}/runs?programId=${program.id}`);
check("the run is listed", listed.body.runs.length === 1 && listed.body.runs[0].id === runId);
const after = (await http<{ program: ProgramDetail }>("GET", `${api}/programs/${program.id}`)).body.program;
check("the program's frontier carries the epoch, head and three islands", after.frontier!.epoch === run.epoch && after.frontier!.head.score === run.bestScore && after.frontier!.islands.length === 3 && after.runs.length === 1);
check("the program carries its score by epoch: the seed first, then each promotion, ending at the head", after.history.length >= 2 && after.history[0].epoch === 1 && after.history[0].score === run.startScore && after.history.at(-1)!.epoch === after.frontier!.head.epoch && after.history.at(-1)!.score === after.frontier!.head.score && after.history.every((p, i) => i === 0 || p.epoch > after.history[i - 1].epoch), after.history);
check("the program list carries the same history", (await http<{ programs: Array<{ history: unknown[] }> }>("GET", `${api}/programs`)).body.programs[0].history.length === after.history.length);
const head = await http<{ files: Array<{ path: string; text?: string }> }>("GET", `${api}/programs/${program.id}/artifacts/${after.frontier!.head.artifact.id}`);
const text = (files: Array<{ path: string; text?: string }>, path: string) => files.find((f) => f.path === path)?.text;
check("the head artifact is the faster version with the protected tests untouched", /new Set/.test(text(head.body.files, "src/dedupe.mjs") ?? "") && text(head.body.files, "tests/cases.json") === text(seedView.body.files, "tests/cases.json"));

const cut = await http<{ spend: SpendSummary }>("GET", `${api}/cascade`);
const spent = cut.body.spend.runs.find((r) => r.runId === runId);
check("spend is recorded against the run and the day, from the price table for the fake model", spent !== undefined && spent.usd > 0 && spent.calls === 8 && cut.body.spend.dayUsd === spent.usd && spent.usd === run.spendUsd, { spent, day: cut.body.spend.dayUsd });
const ledgerView = (await http<{ ledger: Array<{ runId: string; purpose: string; tier: string; costUsd: number; at: number }> }>("GET", `${api}/cascade`)).body.ledger;
check("the cascade view lists the latest settled calls, newest first", ledgerView.length >= 8 && ledgerView.every((l, i) => i === 0 || l.at <= ledgerView[i - 1].at) && ledgerView.some((l) => l.runId === runId && l.purpose === "explore" && l.costUsd > 0), ledgerView.slice(0, 2));
check("a bad cascade config is refused", (await http("PUT", `${api}/cascade`, { config: { stagnationWaves: 0 } })).status === 400);
const cfg = (await http<{ config: Record<string, unknown> }>("GET", `${api}/cascade`)).body.config;
const put = await http<{ config: { dailyCapUsd: number } }>("PUT", `${api}/cascade`, { config: { ...cfg, dailyCapUsd: 25 } });
check("the cascade rules can be changed and read back", put.status === 200 && put.body.config.dailyCapUsd === 25 && (await http<{ config: { dailyCapUsd: number } }>("GET", `${api}/cascade`)).body.config.dailyCapUsd === 25);

const sw = await http<{ settings: { allowUnjailed: boolean } }>("GET", `${api}/settings`);
check("the switch that allows runs without a jail is visible and off", sw.status === 200 && sw.body.settings.allowUnjailed === false, sw);
check("a setting that is not true or false is refused", (await http("PUT", `${api}/settings`, { settings: { allowUnjailed: "yes" } })).status === 400);
check("a runs listing for a program id with .. in it is refused", [400, 404].includes((await http("GET", `${api}/runs?programId=..%2F..`)).status));
check("the cascade view carries the settings and the jail", (await http<{ settings: unknown; jail: string }>("GET", `${api}/cascade`)).body.settings !== undefined);

const explore = stack.fakeRequests().filter((r) => r.rule === "u22-swarm-explore");
check("every worker was a single stateless prompt: no chat history, only the handoff", explore.length === 8 && explore.every((r) => r.userTexts.length === 1 && !r.messages.some((m) => m.role === "assistant" || m.role === "tool") && /Parent files:/.test(r.userTexts[0])), explore.map((r) => r.userTexts.length));

const again = openStream(`${api}/runs/${runId}/events?after=${seen.length - 2}`);
const late = await again;
await sleep(300);
check("replaying a finished run from a later event returns the rest and ends", late.events.length === 2 && (late.events[1] as unknown as SwarmEvent).type === "run-stopped", late.events.map((e) => (e as unknown as SwarmEvent).seq));
late.close();

const generalId = (await http<{ channels: Channel[] }>("GET", `${stack.api}/api/workspaces/${ws.id}/channels`)).body.channels.find((c) => c.isGeneral)!.id;
const feed = async () => (await http<{ messages: ConversationMessage[] }>("GET", `${stack.api}/api/channels/${generalId}/messages`)).body.messages;
let notes = await feed();
for (let i = 0; i < 40 && !notes.some((m) => /stopped/.test(m.body)); i++) {
  await sleep(150);
  notes = await feed();
}
check("the run's start, each promotion and its stop are posted to #general as the lead", notes.some((m) => /started on Faster dedupe: 2 waves of 4/.test(m.body)) && notes.some((m) => /moved to v2: score [\d.]+, from [\d.]+/.test(m.body)) && notes.some((m) => new RegExp(`Run ${runId} on Faster dedupe stopped \\(all planned waves ran\\): \\d+ promotion`).test(m.body)) && notes.every((m) => m.actorKind === "agent" && m.actorId === "main"), notes.map((m) => m.body));
const noDeliveries = await Promise.all(notes.map(async (m) => (await http<{ deliveries: unknown[] }>("GET", `${stack.api}/api/messages/${m.id}/deliveries`)).body.deliveries.length));
check("a milestone wakes no agent", noDeliveries.every((n) => n === 0), noDeliveries);
check("a run started without a workspace posts nothing", !(await feed()).some((m) => /Run run-[0-9a-f]+ started/.test(m.body) && !m.body.includes(runId)));

const chat = (await http<{ chat: ChatSession }>("POST", `${stack.api}/api/workspaces/${ws.id}/chats`, {})).body.chat.id;
const chatStream = await openStream(`${stack.api}/api/chats/${chat}/stream`);
const lead = async (args: unknown) => {
  await http("POST", `${stack.api}/api/chats/${chat}/messages`, { prompt: `#swarm-tool ${JSON.stringify(args)}` });
  const result = (await chatStream.next((e) => e.type === "tool_result", 30_000)) as Extract<StreamEvent, { type: "tool_result" }>;
  await chatStream.next((e) => e.type === "run_end", 30_000);
  return result;
};
const listedByLead = await lead({ action: "list_programs" });
check("the lead's swarm tool lists programs with epoch and head score", /"id": "faster-dedupe"/.test(listedByLead.output) && /"epoch": "v\d+"/.test(listedByLead.output) && /"head_score": [\d.]+/.test(listedByLead.output), listedByLead.output);
check("it lists the bundled examples beside them", /"id": "circle-packing"/.test(listedByLead.output) && /"id": "factory-scheduling"/.test(listedByLead.output), listedByLead.output);
const unknown = await lead({ action: "add_example", example_id: "nothing" });
check("an example that does not exist is refused with the ones that do", /no example called nothing/.test(unknown.output) && /circle-packing/.test(unknown.output), unknown.output);
const programCount = async () => (await http<{ programs: unknown[] }>("GET", `${api}/programs`)).body.programs.length;
const had = await programCount();
const added = [await lead({ action: "add_example", example_id: "factory-scheduling" }), await lead({ action: "add_example", example_id: "factory-scheduling" })];
check("the lead adds an example once, however often it is asked", added.every((a) => /"id": "factory-scheduling"/.test(a.output)) && (await programCount()) === had + 1, added.map((a) => a.output));
const runsByLead = await lead({ action: "list_runs", program_id: program.id });
check("the lead sees how many candidates a run tried and how many passed", /"tried": [1-9]\d*/.test(runsByLead.output) && /"verified": [1-9]\d*/.test(runsByLead.output) && /"start_score": [\d.]+/.test(runsByLead.output), runsByLead.output);
const frontierByLead = await lead({ action: "frontier", program_id: program.id });
check("the lead reads a frontier: head, islands and recent runs", /"head": \{/.test(frontierByLead.output) && /"islands": \[/.test(frontierByLead.output) && new RegExp(runId).test(frontierByLead.output), frontierByLead.output);
const noProgram = await lead({ action: "start_run" });
check("a start with no program says what is missing", /`program_id` is required/.test(noProgram.output), noProgram.output);
const startedByLead = await lead({ action: "start_run", program_id: program.id, waves: 40, wave_size: 4 });
const leadRunId = /"run": "(run-[0-9a-f]{8})"/.exec(startedByLead.output)?.[1];
check("the lead starts a run", Boolean(leadRunId) && (await http<{ run: RunSummary }>("GET", `${api}/runs/${leadRunId}`)).body.run.status === "running", startedByLead.output);
const leadTap = await openStream(`${api}/runs/${leadRunId}/events`);
await leadTap.next(((e: unknown) => (e as SwarmEvent).type === "wave-started") as never, 60_000);
leadTap.close();
const busy = await lead({ action: "start_run", program_id: program.id });
check("a second start on the same program is refused in plain words", /already has a run going/.test(busy.output), busy.output);
const stoppedByLead = await lead({ action: "stop_run", run_id: leadRunId });
const leadRun = (await http<{ run: RunSummary }>("GET", `${api}/runs/${leadRunId}`)).body.run;
check("the lead stops it, and the engine records the owner stop", /"stop_reason": "stopped-by-owner"/.test(stoppedByLead.output) && leadRun.stopReason === "stopped-by-owner", leadRun);
let afterLead = await feed();
for (let i = 0; i < 40 && !afterLead.some((m) => m.body.includes(`Run ${leadRunId} on`)); i++) {
  await sleep(150);
  afterLead = await feed();
}
check("the lead's run posts its own milestones to the lead's workspace", afterLead.some((m) => m.body.includes(`Run ${leadRunId} started`)) && afterLead.some((m) => m.body.includes(`Run ${leadRunId} on Faster dedupe stopped (you stopped it)`)), afterLead.map((m) => m.body));
chatStream.close();
const raced = await http<{ run: RunSummary }>("POST", `${api}/programs/${program.id}/runs`, { settings: { waves: 40, waveSize: 4, concurrency: 2 } });
const racedStop = await http<{ run: RunSummary }>("POST", `${api}/runs/${raced.body.run.id}/stop`);
check("a run stopped the moment it starts, before its first wave, is a stop by the owner, not an error", racedStop.body.run.status === "stopped" && racedStop.body.run.stopReason === "stopped-by-owner", racedStop.body.run);

const second = await http<{ run: RunSummary }>("POST", `${api}/programs/${program.id}/runs`, { settings: { waves: 40, waveSize: 4, concurrency: 2 } });
const secondId = second.body.run.id;
const tap2 = await openStream(`${api}/runs/${secondId}/events`);
await tap2.next(((e: unknown) => (e as SwarmEvent).type === "wave-started") as never, 60_000);
const stopStarted = Date.now();
const stop = await http<{ run: RunSummary }>("POST", `${api}/runs/${secondId}/stop`);
check("stopping returns promptly even while candidates are being verified", Date.now() - stopStarted < 4000, Date.now() - stopStarted);
check("the owner can stop a run", stop.status === 200 && stop.body.run.status === "stopped" && stop.body.run.stopReason === "stopped-by-owner", stop);
const stopEvt = await tap2.next(((e: unknown) => (e as SwarmEvent).type === "run-stopped") as never, 20_000);
check("the stop shows on the stream", (stopEvt as unknown as SwarmEvent & { reason: string }).reason === "stopped-by-owner");
tap2.close();

const third = await http<{ run: RunSummary }>("POST", `${api}/programs/${program.id}/runs`, { settings: { waves: 40, waveSize: 4, concurrency: 2 } });
const thirdId = third.body.run.id;
const tap3 = await openStream(`${api}/runs/${thirdId}/events`);
await tap3.next(((e: unknown) => (e as SwarmEvent).type === "wave-started") as never, 60_000);
tap3.close();
const runCount = (await http<{ runs: RunSummary[] }>("GET", `${api}/runs`)).body.runs.length;
await stack.restartBridge();
const revived = (await http<{ run: RunSummary }>("GET", `${api}/runs/${thirdId}`)).body.run;
check("a run that was going when the bridge restarted is marked interrupted", revived.status === "stopped" && revived.stopReason === "interrupted", revived);
const kept = (await http<{ program: ProgramDetail }>("GET", `${api}/programs/${program.id}`)).body.program;
check("programs, frontier and runs survive the restart", kept.frontier!.epoch >= after.frontier!.epoch && kept.runs.length === runCount);

await finish();
