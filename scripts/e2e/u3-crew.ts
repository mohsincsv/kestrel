// U3: the crew through the public API. The lead dispatches specialists (wait, background, parallel, chain) and
// starts tasks through the fake model; results, agent-update and task-update steers, caps, stop, restart, the
// run list route and the specialist session files are checked from outside. The conversation-caller rule for
// tasks is checked at unit level at the end, because the conversation kind is built by another unit.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatSession, CrewRun, RunProjection, SessionRecord, StreamEvent, TaskRun, ToolCallBlock } from "../../shared/types.js";
import { check, finish, http, makeWorkspace, openStream, type StreamTap, startStack } from "./harness.js";

const stack = await startStack();
const api = (path: string) => `${stack.api}${path}`;
const wsDir = makeWorkspace({ "notes.txt": "beta\nalpha\n" });
const wsId: string = (await http("POST", api("/api/workspaces"), { path: wsDir })).body.workspace.id;
const outputs = join(stack.home, "sessions", wsId, ".kernel-state", "outputs");

interface Chat {
  id: string;
  tap: StreamTap;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, probe: () => Promise<T | undefined | null | false> | T | undefined | null | false, timeoutMs = 20_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

async function newChat(): Promise<Chat> {
  const created = await http<{ chat: ChatSession }>("POST", api(`/api/workspaces/${wsId}/chats`), { modelTier: "balanced" });
  const id = created.body.chat.id;
  return { id, tap: await openStream(api(`/api/chats/${id}/stream`)) };
}

const getChat = async (id: string) => (await http<{ chat: ChatSession & { running: boolean } }>("GET", api(`/api/chats/${id}`))).body.chat;
const runsOf = async (parentId: string) => (await http<{ runs: CrewRun[] }>("GET", api(`/api/runs?parentId=${encodeURIComponent(parentId)}`))).body.runs;
const runById = async (parentId: string, id: string) => (await runsOf(parentId)).find((r) => r.id === id);

/** Waits until the chat has stayed idle for a moment, so updates still in flight have landed. */
async function idle(chat: Chat): Promise<void> {
  let quiet = 0;
  await waitFor(`${chat.id} to go idle`, async () => {
    quiet = (await getChat(chat.id)).running ? 0 : quiet + 1;
    return quiet >= 8;
  });
}

function eventAfter(chat: Chat, from: number, pred: (e: StreamEvent) => boolean, timeoutMs?: number): Promise<StreamEvent> {
  return waitFor("a stream event", () => chat.tap.events.slice(from).find(pred), timeoutMs);
}

/** Sends a prompt to an idle chat, waits for the run it starts to end, and returns that turn's tool calls. */
async function turn(chat: Chat, prompt: string, timeoutMs?: number): Promise<ToolCallBlock[]> {
  await idle(chat);
  const from = chat.tap.events.length;
  const sent = await http("POST", api(`/api/chats/${chat.id}/messages`), { prompt });
  if (sent.status !== 202 || !sent.body.userMessage) throw new Error(`send "${prompt}" did not start a run: ${JSON.stringify(sent)}`);
  await eventAfter(chat, from, (e) => e.type === "run_end", timeoutMs);
  const messages = (await getChat(chat.id)).messages;
  const at = messages.findIndex((m) => m.id === sent.body.userMessage.id);
  return messages.slice(at + 1).flatMap((m) => (m.role === "assistant" ? (m.tools ?? []) : []));
}

/** The labelled agent-update row whose text matches, once the steer backbone has delivered it. */
async function updateRow(chat: Chat, re: RegExp, timeoutMs?: number) {
  return waitFor(`an update matching ${re}`, async () => (await getChat(chat.id)).messages.find((m) => m.meta?.kind === "agent-update" && re.test(m.text)), timeoutMs);
}

const parse = (block: ToolCallBlock | undefined) => JSON.parse(block?.result ?? "null");
const requestWith = (text: string) => stack.fakeRequests().find((r) => r.userTexts.at(-1)?.includes(text));
const sessionEntries = (file: string): Array<Record<string, any>> =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

const A = await newChat();

// ---- roster and actions that are not built ----

const rosterCall = (await turn(A, "#u3-roster"))[0];
const roster = parse(rosterCall) as Array<Record<string, unknown>>;
const critic = roster.find((r) => r.agent === "critic");
check(
  "roster lists the five specialists with their tier and session mode",
  roster.length === 5 && critic?.session_mode === "persistent" && critic.tier === "balanced" && roster.find((r) => r.agent === "engineer")?.tier === "economy",
  roster,
);
const parked = (await turn(A, "#u3-park"))[0];
check("an agents action that is not built yet is a tool error that names it", Boolean(parked?.isError) && /"park" is not built yet/.test(parked?.result ?? ""), parked?.result);

// ---- dispatch with wait ----

const waited = parse((await turn(A, "#u3-wait"))[0]);
check(
  "dispatch with wait returns the specialist's answer",
  waited?.execution === "wait" && waited.strategy === "parallel" && waited.delivery === "full" && waited.results?.[0]?.agent === "critic" && waited.results[0].status === "completed" && waited.results[0].output === "CRITIC-SAYS-42",
  waited,
);
const criticRun = (await runsOf(A.id)).find((r) => r.agentId === "critic")!;
check(
  "the run record names the persistent session, the roster tier and the saved output",
  criticRun?.kind === "specialist" && criticRun.sessionId === `spec-${A.id}-critic` && criticRun.modelTier === "balanced" && criticRun.status === "completed" && /^out_[0-9a-f]{20}$/.test(criticRun.outputRef ?? ""),
  criticRun,
);
const savedMeta = JSON.parse(readFileSync(join(outputs, `${criticRun.outputRef}.json`), "utf8"));
check(
  "the whole output sits in the workspace output store, tagged with the run",
  readFileSync(join(outputs, `${criticRun.outputRef}.txt`), "utf8") === "CRITIC-SAYS-42" && savedMeta.run_id === criticRun.id && savedMeta.tool === "agents",
  savedMeta,
);
const specView = (await http<{ run: RunProjection }>("GET", api(`/api/runs/${criticRun.sessionId}`))).body.run;
check("the specialist is a pool session of kind specialist under the chat", specView?.record.kind === "specialist" && specView.record.parentId === A.id && specView.record.agentId === "critic", specView?.record);
const invocation = sessionEntries(specView.sessionFile!).find((e) => e.type === "custom" && e.customType === "kestrel.specialist_invocation");
check(
  "the specialist's session file records the invocation",
  invocation?.data?.runId === criticRun.id &&
    invocation.data.agentId === "critic" &&
    invocation.data.parentSessionId === A.id &&
    invocation.data.chatId === A.id &&
    invocation.data.modelTier === "balanced" &&
    String(invocation.data.task).includes("#u3-say CRITIC-SAYS-42"),
  invocation,
);
const criticReq = requestWith("#u3-say CRITIC-SAYS-42");
check(
  "the specialist runs on its persona, an identity block and the crew roster",
  Boolean(criticReq?.system.startsWith("You are Critic")) && Boolean(criticReq?.system.includes("## Who you are here")) && Boolean(criticReq?.system.includes("**Scout** (`scout`")),
  criticReq?.system.slice(0, 300),
);
check("a specialist is offered file tools but no agents or tasks tool", Boolean(criticReq?.tools.includes("read")) && !criticReq?.tools.includes("agents") && !criticReq?.tools.includes("tasks"), criticReq?.tools);
const leadReq = requestWith("#u3-wait");
check("the lead is offered agents and tasks and is told how to dispatch", Boolean(leadReq?.tools.includes("agents") && leadReq.tools.includes("tasks")) && Boolean(leadReq?.system.includes("`dispatch`")), leadReq?.tools);

// ---- dispatch in the background ----

const bgFrom = A.tap.events.length;
const receipt = parse((await turn(A, "#u3-bg"))[0]);
check("background dispatch returns a receipt at once", receipt?.execution === "background" && receipt.runs?.[0]?.agent === "scout" && receipt.runs[0].status === "running", receipt);
const bgUpdate = await updateRow(A, /^agent-update agent=scout/);
check(
  "when the job ends, an agent-update line with agent, status, run, output ref and output reaches the lead",
  new RegExp(`^agent-update agent=scout status=completed run=${receipt?.runs?.[0]?.run} output_ref=out_[0-9a-f]{20} output=SCOUT-FOUND-7$`).test(bgUpdate.text),
  bgUpdate.text,
);
const bgStart = await eventAfter(A, bgFrom, (e) => e.type === "run_start" && e.userMessage?.meta?.kind === "agent-update");
await eventAfter(A, A.tap.events.indexOf(bgStart), (e) => e.type === "run_end");
const answered = (await getChat(A.id)).messages.at(-1);
check("the update starts a labelled run and the lead answers it", answered?.role === "assistant" && answered.text.startsWith("Lead saw: agent-update agent=scout"), answered?.text);

// ---- parallel and chain ----

const par = parse((await turn(A, "#u3-parallel"))[0]);
check(
  "parallel returns every job's result",
  par?.results?.map((r: { agent: string; output: string; status: string }) => `${r.agent}:${r.status}:${r.output}`).join(",") === "engineer:completed:ENG-1,analyst:completed:ANA-2",
  par,
);
const parRuns = (await runsOf(A.id)).filter((r) => r.kind === "specialist" && r.strategy === "parallel" && (r.agentId === "engineer" || r.agentId === "analyst"));
const [eng, ana] = ["engineer", "analyst"].map((a) => parRuns.find((r) => r.agentId === a)!);
check("parallel jobs overlap in time", Boolean(eng && ana) && ana.startedAt! < eng.endedAt! && eng.startedAt! < ana.endedAt!, parRuns);
check("an invocation specialist gets a fresh session per job", eng?.sessionId === `spec-${eng?.id}` && ana?.sessionId === `spec-${ana?.id}`, [eng?.sessionId, ana?.sessionId]);

const chain = parse((await turn(A, "#u3-chain"))[0]);
check(
  "chain runs the jobs in order and returns both results",
  chain?.strategy === "chain" && chain.results?.map((r: { agent: string; output: string }) => `${r.agent}:${r.output}`).join(",") === "critic:CHAIN-A,planner:CHAIN-B",
  chain,
);
const plannerReq = requestWith("#u3-say CHAIN-B");
check("chain hands the next job the previous job's output", Boolean(plannerReq?.userTexts.at(-1)?.includes("Output from the previous step (critic):\n\nCHAIN-A")), plannerReq?.userTexts.at(-1));
const criticAgain = requestWith("#u3-say CHAIN-A");
check("a persistent specialist resumes its session for the chat, earlier brief included", Boolean(criticAgain?.userTexts.some((t) => t.includes("CRITIC-SAYS-42"))), criticAgain?.userTexts);
const plannerRun = (await runsOf(A.id)).find((r) => r.agentId === "planner")!;
check("a job's model_tier overrides the roster tier", plannerRun?.modelTier === "economy", plannerRun);

const recovered = parse((await turn(A, "#u3-recover", 30_000))[0]);
check(
  "wait follows a specialist through model-error recovery to its real end",
  recovered?.results?.[0]?.status === "completed" && recovered.results[0].output === "Recovered after the error.",
  recovered,
);

// ---- caps ----

const breadth = (await turn(A, "#u3-breadth"))[0];
check("a dispatch over the breadth cap is refused with the cap", Boolean(breadth?.isError) && /at most 4 jobs/.test(breadth?.result ?? ""), breadth?.result);

const held = parse((await turn(A, "#u3-hold4"))[0]);
check("four held jobs start in the background", held?.runs?.length === 4 && held.runs.every((r: { status: string }) => r.status === "running"), held);
const perChat = (await turn(A, "#u3-one-more"))[0];
check("a fifth running specialist in one chat is refused with the cap", Boolean(perChat?.isError) && /cap is 4 at once/.test(perChat?.result ?? ""), perChat?.result);

const B = await newChat();
const heldB = parse((await turn(B, "#u3-hold4"))[0]);
const C = await newChat();
const total = (await turn(C, "#u3-one-more"))[0];
check("a ninth running specialist across chats is refused with the total cap", heldB?.runs?.length === 4 && Boolean(total?.isError) && /across all chats, and the cap is 8/.test(total?.result ?? ""), total?.result);

// ---- message and stop ----

const heldEng: string = held.runs.find((r: { agent: string }) => r.agent === "engineer").run;
const msg = (await turn(A, `#u3-message ${heldEng}`))[0];
check("message steers a running specialist", !msg?.isError && /Sent to engineer/.test(msg?.result ?? ""), msg?.result);
const stopOne = parse((await turn(A, `#u3-stop ${heldEng}`))[0]);
check("stop by run id stops that run", stopOne?.[0]?.run === heldEng && stopOne[0].status === "stopped" && (await runById(A.id, heldEng))?.status === "stopped", stopOne);
const stopUpdate = await updateRow(A, new RegExp(`^agent-update agent=engineer status=stopped run=${heldEng}`, "m"));
check("a stopped background run still reports back", Boolean(stopUpdate), stopUpdate?.text);
await turn(A, "#u3-stop-agents analyst,scout,planner");
await turn(B, "#u3-stop-agents engineer,analyst,scout,planner");
const stillActive = [...(await runsOf(A.id)), ...(await runsOf(B.id))].filter((r) => r.status === "queued" || r.status === "running");
check("stop by agent stops every held run", stillActive.length === 0, stillActive.map((r) => `${r.id}:${r.status}`));
const msgDone = (await turn(A, `#u3-message ${heldEng}`))[0];
check("message to a run that ended is refused", Boolean(msgDone?.isError) && /No running run/.test(msgDone?.result ?? ""), msgDone?.result);
const fetched = parse((await turn(A, `#u3-result ${criticRun.id}`))[0]);
check("result returns a finished run's whole output", fetched?.output === "CRITIC-SAYS-42" && fetched.status === "completed", fetched);
const listed = parse((await turn(A, "#u3-runs"))[0]) as Array<{ run: string; status: string }>;
check("runs lists the chat's runs newest first", listed?.length > 5 && listed.some((r) => r.run === heldEng && r.status === "stopped"), listed?.slice(0, 3));

const chainHold = parse((await turn(A, "#u3-chain-hold"))[0]);
const [holdStep, nextStep] = chainHold.runs as Array<{ run: string; status: string }>;
check("a background chain starts its first step and queues the rest", holdStep?.status === "running" && nextStep?.status === "queued", chainHold);
await turn(A, `#u3-stop ${holdStep.run}`);
const skipped = await waitFor("the queued step to settle", async () => {
  const r = await runById(A.id, nextStep.run);
  return r?.status !== "queued" && r;
});
check("stopping a chain step skips the steps after it, which never reach the model", skipped.status === "skipped" && !requestWith("NEVER-SENT"), skipped);

// ---- tasks ----

const started = (await turn(A, "#u3-task"))[0];
check("create_task starts a background task", !started?.isError && /Started task "tidy-notes" \(task-[0-9a-f]{8}\) with engineer/.test(started?.result ?? ""), started?.result);
const taskUpdate = await updateRow(A, /^task-update task=tidy-notes/);
check("when the task settles, a task-update line with task, agent and status reaches the starter", taskUpdate.text === "task-update task=tidy-notes agent=engineer status=completed", taskUpdate.text);
const taskRun = (await runsOf(A.id)).find((r): r is TaskRun => r.kind === "task" && r.taskId === "tidy-notes")!;
check("the task runs in its own session on the caller's tier", taskRun?.sessionId === taskRun?.id && /^task-[0-9a-f]{8}$/.test(taskRun.id) && taskRun.modelTier === "balanced" && taskRun.status === "completed", taskRun);
const taskReq = requestWith('Task "tidy-notes":');
check(
  "the task session gets the brief, the context and what done means",
  Boolean(taskReq?.userTexts.at(-1)?.includes("Context:\nnotes.txt has two lines.")) && Boolean(taskReq?.userTexts.at(-1)?.includes("Done means: the notes are sorted")),
  taskReq?.userTexts.at(-1),
);
check("the task prompt says to report back when done", Boolean(taskReq?.system.includes("## Report back when done")), taskReq?.system.slice(0, 300));
check("a task is offered update_plan but no agents or tasks tool", Boolean(taskReq?.tools.includes("update_plan")) && !taskReq?.tools.includes("agents") && !taskReq?.tools.includes("tasks"), taskReq?.tools);
const taskStatus = parse((await turn(A, "#u3-task-status tidy-notes"))[0]);
check("task_status shows the report", taskStatus?.status === "completed" && taskStatus.report === "TASK-DONE-9", taskStatus);

const holdTasks = await turn(A, "#u3-task-hold 1-5");
check("five tasks start in one chat", holdTasks.length === 5 && holdTasks.every((t) => !t.isError), holdTasks.map((t) => t.result));
const sixth = (await turn(A, "#u3-task-hold 6-6"))[0];
check("a sixth running task in one chat is refused with the cap", Boolean(sixth?.isError) && /the cap is 5/.test(sixth?.result ?? ""), sixth?.result);
const steered = (await turn(A, "#u3-task-steer hold-1"))[0];
const followed = (await turn(A, "#u3-task-follow hold-2"))[0];
check("steer_task and follow_up_task reach a running task", /^Sent to "hold-1"/.test(steered?.result ?? "") && /^Queued for "hold-2"/.test(followed?.result ?? ""), [steered?.result, followed?.result]);
await turn(B, "#u3-task-hold 1-5");
await turn(C, "#u3-task-hold 1-2");
const thirteenth = (await turn(C, "#u3-task-hold 3-3"))[0];
check("a thirteenth running task across chats is refused with the total cap", Boolean(thirteenth?.isError) && /across all chats, and the cap is 12/.test(thirteenth?.result ?? ""), thirteenth?.result);
const stopTasks = await turn(A, "#u3-task-stop 1-5");
check("stop_task stops each task", stopTasks.length === 5 && stopTasks.every((t) => /is stopped\.$/.test(t.result ?? "")), stopTasks.map((t) => t.result));
const stoppedUpdate = await updateRow(A, /^task-update task=hold-3 agent=main status=stopped$/m);
check("a stopped task still reports back, lines from one tick batched into one update", Boolean(stoppedUpdate) && stoppedUpdate.text.split("\n").length === 5, stoppedUpdate?.text);
await turn(B, "#u3-task-stop 1-5");
await turn(C, "#u3-task-stop 1-2");
const worktree = (await turn(A, "#u3-worktree"))[0];
check("worktree isolation is a clear not-built error", Boolean(worktree?.isError) && /"worktree" is not built yet/.test(worktree?.result ?? ""), worktree?.result);
const resume = (await turn(A, "#u3-task-resume"))[0];
check("a tasks action that is not built yet is a tool error that names it", Boolean(resume?.isError) && /"resume_task" is not built yet/.test(resume?.result ?? ""), resume?.result);

// ---- the run list route and restart ----

const all = await runsOf(A.id);
check(
  "GET /api/runs?parentId= lists the chat's specialist runs and tasks with their status",
  all.some((r) => r.kind === "specialist" && r.status === "completed") && all.some((r) => r.kind === "task" && r.status === "stopped") && all.every((r) => r.parentId === A.id),
  all.length,
);
check("GET /api/runs without parentId is refused", (await http("GET", api("/api/runs"))).status === 400);
check("another session's runs stay out of the list", (await runsOf(C.id)).every((r) => r.parentId === C.id) && (await runsOf("chat-nobody")).length === 0);

const beforeRestart = parse((await turn(C, "#u3-one-more"))[0]);
const orphan: string = beforeRestart?.runs?.[0]?.run;
await stack.restartBridge();
const afterRestart = await runById(C.id, orphan);
check("a run the old bridge was running is marked failed after a restart", afterRestart?.status === "failed" && /restarted/.test(afterRestart.error ?? ""), afterRestart);

// ---- the conversation caller rule, at unit level ----

const unitHome = mkdtempSync(join(tmpdir(), "kestrel-u3-unit-"));
process.env.KESTREL_HOME = unitHome;
try {
  const { taskTools } = await import("../../server/bridge/extensions/tasks.js");
  const { toolsFor } = await import("../../server/bridge/kinds.js");
  const opened: SessionRecord[] = [];
  const pool = {
    get: async (record: SessionRecord) => {
      opened.push(record);
      throw new Error("unit check: no sessions");
    },
    peek: () => undefined,
    notify: async () => true,
  };
  const toolFor = (record: SessionRecord) => {
    let tool: any;
    taskTools({ record, pool, read: () => null } as any)({ registerTool: (t: unknown) => (tool = t) } as any);
    return (args: Record<string, unknown>) => tool.execute("call-1", args, undefined, undefined, {});
  };
  const base = { workspaceId: "ws-unit", cwd: unitHome, tier: "balanced" as const, createdAt: new Date().toISOString() };
  const fromConversation = toolFor({ ...base, id: "conv-abcd1234-critic", kind: "conversation", agentId: "critic" });
  const followUp = await fromConversation({ action: "follow_up_task", task_id: "x", message: "more" });
  check(
    "a conversation may not use follow_up_task",
    Boolean(followUp.isError) && followUp.content[0].text.includes("create_task, list_tasks, task_status, steer_task, stop_task"),
    followUp.content[0].text,
  );
  const created = await fromConversation({ action: "create_task", task_id: "answer", task: "Look into it." });
  const child = opened.at(-1);
  check(
    "a task started from a conversation loses agents, channels and issues",
    !created.isError && child?.kind === "task" && child.parentId === "conv-abcd1234-critic" && ["agents", "channels", "issues"].every((t) => child.disabledTools?.includes(t)),
    child,
  );
  check("toolsFor drops a record's disabled tools", toolsFor({ ...child!, disabledTools: ["update_plan"] }).includes("update_plan") === false && toolsFor({ ...child!, disabledTools: undefined }).includes("update_plan"));
  await toolFor({ ...base, id: "chat-unit", kind: "chat", agentId: "main" })({ action: "create_task", task_id: "plain", task: "Look into it." });
  check("a task started from a chat keeps its kind's tools", opened.at(-1)?.parentId === "chat-unit" && opened.at(-1)?.disabledTools === undefined, opened.at(-1));
} finally {
  rmSync(unitHome, { recursive: true, force: true });
}

await finish();
