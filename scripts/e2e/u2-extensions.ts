// U2: Kestrel's pi extensions through the public API (kestrel-api's proxy): the live workspace context,
// every Kestrel tool, the output store, ask_user answers, the notify backbone, model-error recovery, the goal
// loop, run labels, generic projections, and replies a bridge restart left unfinished.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AskUserPending, ChatSession, RunProjection, StreamEvent } from "../../shared/types.js";
import { textOf } from "./fake-llm-rules.js";
import { check, type FakeLogEntry, finish, http, makeWorkspace, openStream, startStack } from "./harness.js";

type Ev<T extends StreamEvent["type"]> = Extract<StreamEvent, { type: T }>;
const is =
  <T extends StreamEvent["type"]>(type: T) =>
  (e: StreamEvent): e is Ev<T> =>
    e.type === type;

const U2_TOOLS = ["goal", "update_plan", "set_session_name", "model_tier", "memory", "board", "workspace_init", "ask_user", "notify"];
const BIG = Array.from({ length: 300 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}: the quick brown fox jumps over the lazy dog`.padEnd(70, ".")).join("\n");

const stack = await startStack();
const api = (path: string) => `${stack.api}${path}`;
const wsDir = makeWorkspace({ "notes.txt": "first note\nsecond note\n", "big.txt": `${BIG}\n` });
const ws = await http("POST", api("/api/workspaces"), { path: wsDir });
const wsId: string = ws.body.workspace.id;
const created = await http<{ chat: ChatSession }>("POST", api(`/api/workspaces/${wsId}/chats`), { modelTier: "balanced" });
const chatId = created.body.chat.id;
let tap = await openStream(api(`/api/chats/${chatId}/stream`));

const getChat = async () => (await http<{ chat: ChatSession & { running: boolean } }>("GET", api(`/api/chats/${chatId}`))).body.chat;
const sessionEntries = async (): Promise<Array<Record<string, any>>> =>
  readFileSync((await getChat()).sessionFile!, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
/** Waits for the first event at or after index `from` that matches. */
const nextFrom = <E extends StreamEvent>(from: number, pred: (e: StreamEvent) => e is E, timeoutMs?: number) =>
  tap.next((e): e is E => tap.events.indexOf(e) >= from && pred(e), timeoutMs) as Promise<E>;
const findLast = <T>(xs: T[], pred: (x: T) => boolean): T | undefined => [...xs].reverse().find(pred);
/** The first model request of the run started by `prompt`. */
const firstRequest = (prompt: string): FakeLogEntry | undefined => stack.fakeRequests().find((r) => r.userTexts.at(-1) === prompt);
const roleBefore = (r: FakeLogEntry | undefined, back: number) => r?.messages[r.messages.length - 1 - back]?.role;
const lastToolText = (r: FakeLogEntry | undefined) => textOf([...(r?.messages ?? [])].reverse().find((m) => m.role === "tool")?.content);

/** Sends a prompt and waits for the end of the run it starts; returns that run's events. */
async function turn(prompt: string, timeoutMs?: number): Promise<StreamEvent[]> {
  const from = tap.events.length;
  const sent = await http("POST", api(`/api/chats/${chatId}/messages`), { prompt });
  if (sent.status !== 202) throw new Error(`send "${prompt}" failed: ${JSON.stringify(sent)}`);
  const end = await nextFrom(from, is("run_end"), timeoutMs);
  return tap.events.slice(from, tap.events.indexOf(end) + 1);
}

// ---- tools on offer, a fixed system prompt, and the live workspace context ----

const initEvents = await turn("#init research");
const initReq = firstRequest("#init research");
check("the lead is offered every U2 tool", U2_TOOLS.every((t) => initReq?.tools.includes(t)), initReq?.tools);
check("the system prompt no longer carries the board, it points at the context message", Boolean(initReq?.system.includes("hidden context message")) && !initReq?.system.includes("Current board:"), initReq?.system.slice(-600));
check("the first run carries a context message saying there is no board yet", initReq?.contextTexts.length === 1 && initReq.contextTexts[0].includes("no board yet"), initReq?.contextTexts);
check(
  "workspace_init writes the research template into .kestrel/",
  ["BOARD.md", "README.md", "MISSION.md"].every((f) => existsSync(join(wsDir, ".kestrel", f))) && initEvents.some((e) => e.type === "tool_result" && !e.isError && e.output.includes("Created: BOARD.md")),
  initEvents.filter(is("tool_result")),
);

await turn("#ack board is here");
const boardText = readFileSync(join(wsDir, ".kestrel", "BOARD.md"), "utf8").trim();
const afterInit = firstRequest("#ack board is here");
check("the next run's context message carries the new board", afterInit?.contextTexts.length === 2 && afterInit.contextTexts[1].includes(boardText.slice(0, 200)), afterInit?.contextTexts.at(-1)?.slice(0, 300));

await turn("#ack nothing changed");
check("an unchanged context is not sent again", firstRequest("#ack nothing changed")?.contextTexts.length === 2, firstRequest("#ack nothing changed")?.contextTexts.length);

await turn("#remember Tester prefers metric units");
check("memory writes the profile tier under KESTREL_HOME/memory", readFileSync(join(stack.home, "memory", "profile.md"), "utf8") === "- Tester prefers metric units\n");
const boardRun = await turn("#board Pilot design #board-v2");
check(
  "board updates one section of .kestrel/BOARD.md",
  readFileSync(join(wsDir, ".kestrel", "BOARD.md"), "utf8").includes("## Working on\n- Pilot design #board-v2") && boardRun.some((e) => e.type === "tool_result" && !e.isError),
  readFileSync(join(wsDir, ".kestrel", "BOARD.md"), "utf8").slice(0, 400),
);
await turn("#ack after board");
const afterBoard = firstRequest("#ack after board")?.contextTexts.at(-1) ?? "";
check("the context message picks up the board change and the new profile fact", afterBoard.includes("Pilot design #board-v2") && afterBoard.includes("Tester prefers metric units"), afterBoard.slice(0, 600));

writeFileSync(join(wsDir, ".kestrel", "BOARD.md"), `${readFileSync(join(wsDir, ".kestrel", "BOARD.md"), "utf8")}\n## Findings\n- Edited by hand #hand-edit\n`);
await turn("#ack after hand edit");
check("a board edit made outside the session reaches the next run", (firstRequest("#ack after hand edit")?.contextTexts.at(-1) ?? "").includes("#hand-edit"));

// ---- session tools and notify ----

const alertRun = await turn("#alert");
check("notify shows the owner an alert", alertRun.some((e) => e.type === "notify" && e.title === "Run finished" && e.body === "All checks done"), alertRun.map((e) => e.type));

const titleRun = await turn("#title Quarterly churn analysis");
const titled = await getChat();
check("set_session_name announces the new title on the stream", titleRun.some((e) => e.type === "session_info_changed" && e.title === "Quarterly churn analysis"), titleRun.map((e) => e.type));
check("set_session_name renames the chat and the pi session", titled.title === "Quarterly churn analysis" && (await sessionEntries()).some((e) => e.type === "session_info" && e.name === "Quarterly churn analysis"), titled.title);

const planRun = await turn("#plan");
const planEntry = findLast(await sessionEntries(), (e) => e.type === "custom" && e.customType === "kestrel_current_plan");
check("update_plan reports progress to the model", planRun.some((e) => e.type === "tool_result" && e.output === "Plan saved: 1 of 3 done; now: Fit the model."), planRun.filter(is("tool_result")));
check("update_plan stores the plan as a kestrel_current_plan custom entry", planEntry?.data?.plan?.length === 3 && planEntry.data.plan[1].status === "in_progress", planEntry);

const tierRun = await turn("#tier frontier");
check("model_tier switches the tier and announces it", tierRun.some((e) => e.type === "session_info_changed" && e.modelTier === "frontier") && (await getChat()).modelTier === "frontier", tierRun.filter(is("tool_result")));
check("model_tier records the switch in the session", (await sessionEntries()).some((e) => e.type === "custom" && e.customType === "kestrel.model_tier" && e.data?.tier === "frontier"));
const tierAsk = await turn("#tier");
check("model_tier without a tier reports the current one", tierAsk.some((e) => e.type === "tool_result" && e.output.startsWith("Current tier: frontier")), tierAsk.filter(is("tool_result")));

// ---- output store ----

const bigRun = await turn("#read big.txt");
const outputsDir = join(stack.home, "sessions", wsId, ".kernel-state", "outputs");
const saved = existsSync(outputsDir) ? readdirSync(outputsDir).filter((f) => f.endsWith(".json")) : [];
const meta = saved[0] ? JSON.parse(readFileSync(join(outputsDir, saved[0]), "utf8")) : null;
const payload = meta ? readFileSync(join(outputsDir, `${meta.id}.txt`), "utf8") : "";
const bigToolReq = stack.fakeRequests().find((r) => roleBefore(r, 0) === "tool" && lastToolText(r).includes("Saved as outputs"));
check("a big tool result is saved with its metadata", saved.length === 1 && /^out_[0-9a-f]{20}$/.test(meta?.id) && meta.tool === "read" && meta.input?.path === "big.txt" && meta.session_id === chatId, meta);
check("the saved payload is the whole result", Buffer.byteLength(payload) > 8192 && payload.includes("line 300"), payload.length);
check("the model sees a preview and the outputs handle, not the whole result", lastToolText(bigToolReq).length < 1500 && lastToolText(bigToolReq).includes(`[Saved as outputs["${meta?.id}"] · read ·`), lastToolText(bigToolReq).slice(-200));
check("the stream shows the same preview", bigRun.some((e) => e.type === "tool_result" && e.output.includes(`outputs["${meta?.id}"]`)));

// ---- ask_user ----

let from = tap.events.length;
await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#ask" });
const asked = (await nextFrom(from, (e): e is Ev<"question"> => e.type === "question" && e.question !== null)).question as AskUserPending;
const waiting = await getChat();
check("ask_user puts the typed questions on the stream", asked.toolCallId.length > 0 && asked.questions.map((q) => q.type).join(",") === "single,multi,text" && asked.questions[0].options?.join(",") === "2024,2025", asked);
check("the call stays pending: the chat is running with the question stored", waiting.running && waiting.pendingQuestion !== null && "toolCallId" in waiting.pendingQuestion! && waiting.pendingQuestion.toolCallId === asked.toolCallId, waiting.pendingQuestion);
const wrongCount = await http("POST", api(`/api/chats/${chatId}/answer`), { toolCallId: asked.toolCallId, answers: ["2025"] });
const wrongId = await http("POST", api(`/api/chats/${chatId}/answer`), { toolCallId: "nope", answers: ["2025", ["bar"], "x"] });
check("an answer with the wrong count or tool call id is refused", wrongCount.status === 400 && wrongId.status === 409, { wrongCount, wrongId });
const answered = await http("POST", api(`/api/chats/${chatId}/answer`), { toolCallId: asked.toolCallId, answers: ["2025", ["bar", "line"], "Keep it short"] });
check("/answer resolves the pending call", answered.status === 200, answered);
await nextFrom(from, (e): e is Ev<"question"> => e.type === "question" && e.question === null);
const askEnd = await nextFrom(from, is("run_end"));
const answerReq = findLast(stack.fakeRequests(), (r) => lastToolText(r).includes("Which dataset?"));
check("the model receives every answer as the tool result", ["Answer: 2025", "Answer: bar, line", "Answer: Keep it short"].every((a) => lastToolText(answerReq).includes(a)) && !askEnd.error, lastToolText(answerReq));
check("the stored question is cleared once answered", (await getChat()).pendingQuestion === null);

from = tap.events.length;
await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#ask" });
await nextFrom(from, (e): e is Ev<"question"> => e.type === "question" && e.question !== null);
const skip = await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "Use the 2025 data #ack" });
check("a message sent while a question waits skips it and is steered in", skip.status === 202 && skip.body.queued === "steer", skip);
await nextFrom(from, is("run_end"));
const skipReq = firstRequest("Use the 2025 data #ack");
check("the model gets the skipped tool result and then the message", roleBefore(skipReq, 1) === "tool" && lastToolText(skipReq).includes("skipped"), skipReq?.messages.slice(-3));

from = tap.events.length;
await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#ask" });
await nextFrom(from, (e): e is Ev<"question"> => e.type === "question" && e.question !== null);
await http("POST", api(`/api/chats/${chatId}/abort`));
const abortEnd = await nextFrom(from, is("run_end"));
check("abort cancels a waiting question and ends the run", abortEnd.aborted === true && tap.events.slice(from).some((e) => e.type === "question" && e.question === null) && (await getChat()).pendingQuestion === null, abortEnd);

// ---- the notify backbone ----

from = tap.events.length;
await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#slowread notes.txt" });
const busyStart = await nextFrom(from, is("run_start"));
await nextFrom(from, is("text_delta"));
const steerLine = "task-update: task=t1 status=done #u2-update-run";
const notified = await http("POST", api(`/api/runs/${chatId}/notify`), { line: steerLine });
check("notify is accepted for a running session", notified.status === 202, notified);
const updateRow = await nextFrom(from, (e): e is Ev<"run_start"> => e.type === "run_start" && Boolean(e.userMessage));
const busyEnd = await nextFrom(from, is("run_end"));
const busyRun = tap.events.slice(from, tap.events.indexOf(busyEnd) + 1);
const steerReq = firstRequest(steerLine);
check("on a running session the update is steered in as a labelled row, in the same run", updateRow.userMessage?.meta?.kind === "agent-update" && updateRow.userMessage.text === steerLine && busyRun.filter(is("run_end")).length === 1 && busyStart.messageId !== updateRow.messageId, updateRow);
check("the model gets the update right after the tool result", roleBefore(steerReq, 1) === "tool", steerReq?.messages.slice(-3).map((m) => m.role));

from = tap.events.length;
const longLine = `task-update: #u2-update-idle ${"x".repeat(700)}`;
const idle = await http("POST", api(`/api/runs/${chatId}/notify`), { line: longLine });
const idleStart = await nextFrom(from, is("run_start"));
const idleEnd = await nextFrom(from, is("run_end"));
check("on an idle session notify starts a run labelled as an agent update", idle.status === 202 && idleStart.userMessage?.meta?.kind === "agent-update" && !idleEnd.error, idleStart);
check("an update line is collapsed and cut to 600 characters", idleStart.userMessage?.text.length === 600 && idleStart.userMessage.text.startsWith("task-update: #u2-update-idle x"), idleStart.userMessage?.text.length);
const idleRows = (await getChat()).messages.slice(-2);
check("the projection keeps the agent-update row and the reply", idleRows[0].meta?.kind === "agent-update" && idleRows[1].text.startsWith("Noted: task-update: #u2-update-idle"), idleRows.map((m) => [m.role, m.meta, m.text.slice(0, 40)]));
check("notify to an unknown session is a 404", (await http("POST", api("/api/runs/chat-nope/notify"), { line: "x" })).status === 404);

// ---- recovery after a model error ----

from = tap.events.length;
await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#fail-once" });
const failedEnd = await nextFrom(from, is("run_end"));
const recovering = await nextFrom(from, (e): e is Ev<"status"> => e.type === "status" && e.status === "recovering 1/6");
const recoveryStart = await nextFrom(from, (e): e is Ev<"run_start"> => e.type === "run_start" && e.userMessage?.meta?.kind === "recovery", 10_000);
const recoveryEnd = await nextFrom(tap.events.indexOf(recoveryStart), is("run_end"));
check("a model error ends the run with the error, then recovery is announced", Boolean(failedEnd.error?.includes("refused")) && recovering.status === "recovering 1/6", failedEnd);
check("the recovery run is labelled and succeeds", !recoveryEnd.error && recoveryEnd.messageId === recoveryStart.messageId, recoveryEnd);
const recoveryRows = (await getChat()).messages.slice(-4);
check(
  "the projection shows the failed reply, the recovery row and the recovered reply",
  Boolean(recoveryRows[1].error) && recoveryRows[2].meta?.kind === "recovery" && recoveryRows[3].text === "Recovered after the error.",
  recoveryRows.map((m) => [m.role, m.meta, m.error, m.text.slice(0, 30)]),
);

// ---- the goal loop ----

const goalOf = (status: string) => (e: StreamEvent): e is Ev<"goal"> => e.type === "goal" && e.goal?.status === status;
const continuationStarts = (fromIdx: number) => tap.events.slice(fromIdx).filter((e) => e.type === "run_start" && e.userMessage?.meta?.kind === "goal-continuation").length;
from = tap.events.length;
await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#goal-create" });
await nextFrom(from, goalOf("active"));
const waitingGoal = await nextFrom(from, goalOf("waiting"), 30_000);
const continuationReqs = stack.fakeRequests().filter((r) => r.userTexts.at(-1)?.startsWith("Continue working toward the goal: Tidy the notes #gcont") && roleBefore(r, 0) === "user");
check("an active goal continues on its own after each run", continuationStarts(from) === 2 && continuationReqs.length === 2, { starts: continuationStarts(from), reqs: continuationReqs.length });
check("a continuation that makes no progress stops the loop as waiting", waitingGoal.goal?.iterations === 2 && Boolean(waitingGoal.goal?.pausedReason), waitingGoal.goal);
await new Promise((r) => setTimeout(r, 800));
check("nothing runs while the goal waits", continuationStarts(from) === 2 && !(await getChat()).running && (await getChat()).goal?.status === "waiting");
check("goal state lives in goal-state custom entries", findLast(await sessionEntries(), (e) => e.type === "custom" && e.customType === "goal-state")?.data?.status === "waiting");
check("the Claude Code goal loop never touched the pi chat", !existsSync(join(stack.home, "goals", `${chatId}.json`)));

from = tap.events.length;
const resumed = await http("POST", api(`/api/chats/${chatId}/goal`), { op: "resume" });
check("the goal strip's resume re-arms the loop", resumed.status === 200 && resumed.body.goal?.status === "active", resumed);
await nextFrom(from, goalOf("waiting"), 20_000);
check("resume runs one more continuation, which stagnates again", continuationStarts(from) === 1);

from = tap.events.length;
await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#goal-complete" });
await nextFrom(from, goalOf("complete"));
await nextFrom(from, is("run_end"));
await new Promise((r) => setTimeout(r, 1200));
const completeGoal = (await getChat()).goal;
check("owner input re-arms the goal and complete ends it for good", tap.events.slice(from).some(goalOf("active")) && completeGoal?.status === "complete" && continuationStarts(from) === 0, completeGoal);

// ---- generic projections ----

const runChat = await http<{ run: RunProjection & { running: boolean } }>("GET", api(`/api/runs/${chatId}`));
check("GET /api/runs/:id reads a chat's projection with its record", runChat.status === 200 && runChat.body.run.record.kind === "chat" && runChat.body.run.messages.length === (await getChat()).messages.length && runChat.body.run.running === false, runChat.body.run?.record);
process.env.KESTREL_HOME = stack.home;
const { runProjections } = await import("../../server/bridge/projections.js");
runProjections.ensure({ id: "task-e2e0001", kind: "task", agentId: "builder", workspaceId: wsId, cwd: wsDir, parentId: chatId, tier: "economy", createdAt: new Date().toISOString() }, "low");
const runTask = await http<{ run: RunProjection & { running: boolean } }>("GET", api("/api/runs/task-e2e0001"));
check("other kinds' projections live in projections/ and read through the same route", runTask.status === 200 && runTask.body.run.record.kind === "task" && runTask.body.run.record.parentId === chatId && existsSync(join(stack.home, "projections", "task-e2e0001.json")), runTask.body);
check("a task projection stays out of the chat list", !(await http("GET", api(`/api/workspaces/${wsId}/chats`))).body.chats.some((c: { id: string }) => c.id === "task-e2e0001"));
const taskNotify = await http("POST", api("/api/runs/task-e2e0001/notify"), { line: "hello" });
let taskWoke = false;
for (let i = 0; i < 100 && !taskWoke; i++) {
  const p = (await http<{ run: RunProjection & { running: boolean } }>("GET", api("/api/runs/task-e2e0001"))).body.run;
  taskWoke = !p.running && p.messages.some((m) => m.meta?.kind === "agent-update" && m.text === "hello");
  if (!taskWoke) await new Promise((r) => setTimeout(r, 100));
}
check("notify resumes a non-chat session from its projection and wakes it with the line", taskNotify.status === 202 && taskWoke, taskNotify);
check("an unknown session id is a 404", (await http("GET", api("/api/runs/spec-nope"))).status === 404);

// ---- a bridge restart mid-question ----

from = tap.events.length;
await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#ask" });
await nextFrom(from, (e): e is Ev<"question"> => e.type === "question" && e.question !== null);
tap.close();
await stack.restartBridge();
tap = await openStream(api(`/api/chats/${chatId}/stream`));
const afterRestart = await getChat();
const cut = afterRestart.messages.at(-1)!;
check(
  "a restart marks the unfinished reply interrupted and drops the dead question",
  afterRestart.pendingQuestion === null && cut.role === "assistant" && Boolean(cut.error?.startsWith("Interrupted")) && cut.tools?.[0]?.name === "ask_user" && cut.tools[0].status === "error",
  { pending: afterRestart.pendingQuestion, cut: { error: cut.error, tools: cut.tools?.map((t) => [t.name, t.status]) } },
);
const resumedRun = await turn("#ack after restart");
check("the chat keeps working after the restart", !resumedRun.find(is("run_end"))?.error);

tap.close();
await finish();
