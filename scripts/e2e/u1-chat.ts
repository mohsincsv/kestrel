// U1: a pi chat through the public API (kestrel-api's proxy): streaming, a tool round-trip, the chat
// projection, steer, abort, a late-subscriber snapshot, resume after a bridge restart, and Claude Code chats.
import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { ChatSession, StreamEvent } from "../../shared/types.js";
import { textOf } from "./fake-llm-rules.js";
import { check, finish, http, makeWorkspace, openStream, startStack } from "./harness.js";

type Ev<T extends StreamEvent["type"]> = Extract<StreamEvent, { type: T }>;
const is =
  <T extends StreamEvent["type"]>(type: T) =>
  (e: StreamEvent): e is Ev<T> =>
    e.type === type;

const TOKEN = "KESTREL-READ-TOKEN-42";

const stack = await startStack();
const api = (path: string) => `${stack.api}${path}`;
const wsDir = makeWorkspace({ "notes.txt": `${TOKEN}\nsecond line\n` });

const ws = await http("POST", api("/api/workspaces"), { path: wsDir });
check("workspace created through the API", ws.status === 201, ws);
const wsId: string = ws.body.workspace.id;

const created = await http<{ chat: ChatSession }>("POST", api(`/api/workspaces/${wsId}/chats`), {});
check("new chat is created through the API proxy and defaults to the pi engine", created.status === 201 && created.body.chat.engine === "pi", created);
const chatId = created.body.chat.id;

let tap = await openStream(api(`/api/chats/${chatId}/stream`));

const sent = await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#read notes.txt" });
check("prompt is accepted with user and assistant message ids", sent.status === 202 && sent.body.userMessage?.text === "#read notes.txt" && Boolean(sent.body.assistantMessageId), sent);
const start = await tap.next(is("run_start"));
const runFrom = tap.cursor();
check("run_start carries the assistant message id the prompt returned", start.messageId === sent.body.assistantMessageId, start);
const end = await tap.next(is("run_end"));
const run = tap.events.slice(runFrom, tap.cursor());
const deltas = run.filter(is("text_delta"));
const text = deltas.map((e) => e.delta).join("");
const toolStart = run.find(is("tool_start"));
const toolDone = run.find(is("tool_use_complete"));
const toolResult = run.find(is("tool_result"));
check("reply text streams as several deltas", deltas.length >= 2 && text.startsWith("Let me read it."), { n: deltas.length, text });
check("tool_start names read at the reply offset where it happened", toolStart?.name === "read" && toolStart.contentOffset === "Let me read it.".length, toolStart);
check("tool_use_complete carries the parsed input", toolDone?.id === toolStart?.id && toolDone?.input.path === "notes.txt", toolDone);
check("tool_result returns the workspace file to the stream", toolResult?.id === toolStart?.id && toolResult?.output.includes(TOKEN) === true && !toolResult?.isError, toolResult);
check("model got the tool result and answered in the same run", text.includes(`Tool said: ${TOKEN}`), text);
check("run_end is clean and reports usage", !end.error && !end.aborted && end.usage?.model === "fake-model" && end.messageId === start.messageId, end);

const afterFirst = (await http<{ chat: ChatSession & { running: boolean } }>("GET", api(`/api/chats/${chatId}`))).body.chat;
const [u1, a1] = afterFirst.messages;
check("projection holds the user row and the assistant row", afterFirst.messages.length === 2 && u1.role === "user" && u1.text === "#read notes.txt" && a1.role === "assistant" && a1.id === start.messageId, afterFirst.messages);
check("projection assistant text interleaves around the tool call", a1.text === `Let me read it.\n\nTool said: ${TOKEN}`, a1.text);
check(
  "projection keeps the finished tool block with input, result and offset",
  a1.tools?.length === 1 && a1.tools[0].name === "read" && a1.tools[0].status === "done" && a1.tools[0].input?.path === "notes.txt" && a1.tools[0].result?.includes(TOKEN) === true && a1.tools[0].contentOffset === 15,
  a1.tools,
);
check("chat is idle after the run and titled from the first prompt", afterFirst.running === false && afterFirst.title === "#read notes.txt", { running: afterFirst.running, title: afterFirst.title });

const firstReq = stack.fakeRequests()[0];
check("system prompt carries the lead persona with the owner filled in", firstReq?.system.includes("Tester") && !firstReq.system.includes("{{") && firstReq.system.includes("## Your crew right now"), firstReq?.system.slice(0, 300));
check("model was offered the chat kind's built-in tools", ["bash", "edit", "find", "grep", "ls", "read", "write"].every((t) => firstReq?.tools.includes(t)), firstReq?.tools);

const byUserText = (t: string) => stack.fakeRequests().find((r) => r.userTexts.at(-1) === t);
const before = (r: { messages: Array<{ role: string }> } | undefined, t: number) => r?.messages[r.messages.length - 1 - t]?.role;

await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#slowread notes.txt" });
await tap.next(is("run_start"));
await tap.next(is("text_delta"));
const steer = await http("POST", api(`/api/chats/${chatId}/steer`), { prompt: "Change of plan #ack" });
check("steer mid-run is queued, not started", steer.status === 202 && steer.body.queued === "steer", steer);
const steerStart = await tap.next((e) => e.type === "run_start" && Boolean(e.userMessage));
check("steer surfaces as a new user row when pi delivers it", (steerStart as Ev<"run_start">).userMessage?.text === "Change of plan #ack", steerStart);
const steerEnd = await tap.next(is("run_end"));
const steerReq = byUserText("Change of plan #ack");
check("steer reaches the model right after the tool result, before its next turn", before(steerReq, 1) === "tool" && before(steerReq, 2) === "assistant", steerReq?.messages.map((m) => m.role));
check("run ends cleanly after answering the steer", !steerEnd.error && !steerEnd.aborted && steerEnd.messageId === (steerStart as Ev<"run_start">).messageId, steerEnd);
const afterSteer = (await http<{ chat: ChatSession }>("GET", api(`/api/chats/${chatId}`))).body.chat.messages.slice(2);
check(
  "projection orders the interrupted reply with its tool, the steer and its answer",
  afterSteer.map((m) => m.role).join(",") === "user,assistant,user,assistant" &&
    afterSteer[1].text.startsWith("reading slowly") &&
    afterSteer[1].tools?.[0]?.status === "done" &&
    afterSteer[2].text === "Change of plan #ack" &&
    afterSteer[3].text === "ack: Change of plan #ack",
  afterSteer.map((m) => [m.role, m.text.slice(0, 30), m.tools?.length]),
);

await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#slowread notes.txt" });
await tap.next(is("run_start"));
await tap.next(is("text_delta"));
const follow = await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#echo after" });
check("a message sent mid-run is queued as a follow-up", follow.status === 202 && follow.body.queued === "followUp", follow);
await tap.next((e) => e.type === "run_start" && e.userMessage?.text === "#echo after");
await tap.next(is("run_end"));
const followReq = byUserText("#echo after");
check("the follow-up waits for the run's final answer, not just the tool result", before(followReq, 1) === "assistant" && before(followReq, 2) === "tool", followReq?.messages.map((m) => m.role));

await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#slow" });
const abortStart = await tap.next(is("run_start"));
await tap.next(is("text_delta"));
const late = await openStream(api(`/api/chats/${chatId}/stream`));
const snap = (await late.next(() => true)) as Ev<"snapshot">;
check("late subscriber first gets a snapshot of the reply so far", snap.type === "snapshot" && snap.message.text.startsWith("slow") && snap.message.id === abortStart.messageId, snap);
late.close();
const aborted = await http("POST", api(`/api/chats/${chatId}/abort`));
check("abort is acknowledged", aborted.status === 200 && aborted.body.aborted === true, aborted);
const abortEnd = await tap.next(is("run_end"));
check("abort mid-run ends with run_end aborted", abortEnd.aborted === true && abortEnd.messageId === abortStart.messageId, abortEnd);
const afterAbort = (await http<{ chat: ChatSession & { running: boolean } }>("GET", api(`/api/chats/${chatId}`))).body.chat;
const abortedRow = afterAbort.messages.find((m) => m.id === abortStart.messageId);
check("projection marks the aborted reply and the chat is idle", abortedRow?.aborted === true && afterAbort.running === false && (abortedRow?.text.length ?? 0) < "slow ".repeat(40).length, abortedRow);
tap.close();

const sessionFile = afterAbort.sessionFile;
const sessionHeader = (file: string) => JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
const linesBefore = sessionFile && existsSync(sessionFile) ? readFileSync(sessionFile, "utf8").trim().split("\n").length : 0;
check("chat records its pi session file under KESTREL_HOME/sessions/<workspace>", Boolean(sessionFile?.startsWith(`${stack.home}/sessions/${wsId}/`)) && linesBefore > 0, sessionFile);

await stack.restartBridge();
tap = await openStream(api(`/api/chats/${chatId}/stream`));
const requestsBefore = stack.fakeRequests().length;
const resumed = await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#recall" });
check("prompt after a bridge restart is accepted", resumed.status === 202, resumed);
const resumedEnd = await tap.next(is("run_end"));
const recallReq = stack.fakeRequests().slice(requestsBefore)[0];
const userTexts = recallReq?.userTexts ?? [];
check(
  "after the restart the model receives the earlier turns",
  userTexts.includes("#read notes.txt") && userTexts.includes("Change of plan #ack") && userTexts.at(-1) === "#recall" && Boolean(recallReq?.messages.some((m) => m.role === "tool" && textOf(m.content).includes(TOKEN))),
  userTexts,
);
check("resumed run finishes cleanly", !resumedEnd.error && !resumedEnd.aborted, resumedEnd);
const afterResume = (await http<{ chat: ChatSession }>("GET", api(`/api/chats/${chatId}`))).body.chat;
check(
  "the resumed chat keeps appending to the same pi session file",
  afterResume.sessionFile === sessionFile && sessionHeader(sessionFile!).id === sessionHeader(afterResume.sessionFile!).id && readFileSync(sessionFile!, "utf8").trim().split("\n").length > linesBefore,
  { before: sessionFile, after: afterResume.sessionFile },
);
tap.close();

const cc = await http<{ chat: ChatSession }>("POST", api(`/api/workspaces/${wsId}/chats`), { engine: "claude-code" });
check("a claude-code chat can still be created", cc.status === 201 && cc.body.chat.engine === "claude-code", cc);
const ccGet = await http<{ chat: ChatSession & { running: boolean } }>("GET", api(`/api/chats/${cc.body.chat.id}`));
check("the claude-code chat reads back idle with no messages", ccGet.status === 200 && ccGet.body.chat.running === false && ccGet.body.chat.messages.length === 0, ccGet.body);
const list = await http<{ chats: Array<{ id: string; engine: string }> }>("GET", api(`/api/workspaces/${wsId}/chats`));
check("the chat list shows both chats with their engines", list.body.chats.length === 2 && list.body.chats.some((c) => c.id === chatId && c.engine === "pi") && list.body.chats.some((c) => c.engine === "claude-code"), list.body);
const bad = await http("POST", api(`/api/workspaces/${wsId}/chats`), { engine: "gpt" });
check("an unknown engine is rejected", bad.status === 400, bad);

tap = await openStream(api(`/api/chats/${chatId}/stream`));
const noRoomFrom = tap.events.length;
await http("POST", api(`/api/chats/${chatId}/messages`), { prompt: "#no-room" });
const noRoomEnd = await tap.next(is("run_end"));
check("a reply cut off before any output says the prompt left no room", /no room to answer/.test(noRoomEnd.error ?? "") && /Settings → Models/.test(noRoomEnd.error ?? ""), noRoomEnd);
const noRoomChat = (await http<{ chat: ChatSession }>("GET", api(`/api/chats/${chatId}`))).body.chat;
check("the cut-off reply keeps that error in the chat", /no room to answer/.test(noRoomChat.messages.at(-1)?.error ?? ""), noRoomChat.messages.at(-1));
check("a cut-off reply starts no recovery", !tap.events.slice(noRoomFrom).some((e) => e.type === "status" && /recovering/.test(String((e as { status?: string }).status))), tap.events.slice(noRoomFrom).map((e) => e.type));
tap.close();

const rawRequest = (port: number, method: string, path: string, headers: Record<string, string>) =>
  new Promise<number>((resolve) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => resolve(0));
    req.end(method === "POST" ? "{}" : undefined);
  });
const apiPort = Number(new URL(api("/")).port);
check("a request addressed to another host name is refused (DNS rebinding)", (await rawRequest(apiPort, "GET", "/api/health", { Host: `evil.example:${apiPort}` })) === 403);
check("a write from another site's page is refused", (await rawRequest(apiPort, "POST", `/api/chats/${chatId}/abort`, { Origin: "https://evil.example", "Content-Type": "text/plain" })) === 403);
check("Kestrel's own page and origin-less tools still get through", (await rawRequest(apiPort, "POST", `/api/chats/${chatId}/abort`, { Origin: `http://127.0.0.1:${apiPort}`, "Content-Type": "application/json" })) < 400 && (await rawRequest(apiPort, "GET", "/api/health", {})) === 200);

await finish();
