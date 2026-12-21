// U4b: channel sessions. kestrel-api's real dispatcher pushes each delivery to the bridge, which runs it as a listen
// session (respond only) or a conversation session (channels, issues) against the fake model. Outcomes are read back
// through kestrel-api's REST routes, the bridge's run projections and the pi session files.
import { readFileSync } from "node:fs";
import type { Channel, ChatSession, ConversationMessage, Delivery, DeliveryPayload, Issue, RunProjection, StreamEvent, ToolCallBlock, Workspace } from "../../shared/types.js";
import { textOf } from "./fake-llm-rules.js";
import { check, type FakeLogEntry, finish, http, makeWorkspace, openStream, PORTS, startStack } from "./harness.js";

const CREW = ["analyst", "critic", "engineer", "main", "planner", "scout"];

Object.assign(process.env, { KESTREL_DISPATCH_INTERVAL_MS: "50", KESTREL_DISPATCH_BACKOFF_MS: "200", KESTREL_DISPATCH_CONCURRENCY: "4" });
const stack = await startStack();
const url = (path: string) => `${stack.api}${path}`;
const BRIDGE_DELIVERIES = `http://127.0.0.1:${PORTS.bridge}/internal/deliveries`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sorted = (xs: string[]) => JSON.stringify([...xs].sort());

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(100);
    value = await read();
  }
  return value;
}

const deliveriesOf = async (messageId: string) => (await http<{ deliveries: Delivery[] }>("GET", url(`/api/messages/${messageId}/deliveries`))).body.deliveries;
const done = (d: Delivery) => d.status === "completed" || d.status === "failed";
const settledCount = (n: number) => (ds: Delivery[]) => ds.length === n && ds.every(done);
const find = (ds: Delivery[], agentId: string, kind = "listen") => ds.find((d) => d.agentId === agentId && d.kind === kind);
const post = async (channelId: string, body: Record<string, unknown>) =>
  (await http<{ message: ConversationMessage; deliveries: Delivery[] }>("POST", url(`/api/channels/${channelId}/messages`), body)).body;
const getMessage = async (id: string) => (await http<{ message: ConversationMessage }>("GET", url(`/api/messages/${id}`))).body.message;
const getThread = async (id: string) => (await http<{ root: ConversationMessage; replies: ConversationMessage[] }>("GET", url(`/api/messages/${id}/thread`))).body;
const runOf = async (sessionId: string) => (await http<{ run: RunProjection & { running: boolean } }>("GET", url(`/api/runs/${sessionId}`))).body.run;
/** The first model request a session made for the turn whose prompt contains `marker`. */
const requestFor = (marker: string, pred: (r: FakeLogEntry) => boolean = () => true) => stack.fakeRequests().find((r) => (r.userTexts.at(-1) ?? "").includes(marker) && pred(r));
const toolResults = (r: FakeLogEntry) => r.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));

const wsDir = makeWorkspace({ "README.md": "channel sessions test\n" });
const workspace: Workspace = (await http("POST", url("/api/workspaces"), { path: wsDir })).body.workspace;
const wsId = workspace.id;
const channelsList = async () => (await http<{ channels: Channel[] }>("GET", url(`/api/workspaces/${wsId}/channels?archived=true`))).body.channels;
const createChannel = async (name: string, members: string[]) => (await http<{ channel: Channel }>("POST", url(`/api/workspaces/${wsId}/channels`), { name, members })).body.channel;
const general = (await channelsList()).find((c) => c.isGeneral) as Channel;

// ---- an owner post in #general: every member triages it in a listen session ----

const triage = await post(general.id, { body: "Should we split the pipeline into ingest and scoring? #u4b-triage" });
const triageId = triage.message.id;
const thread8 = triageId.replace(/^msg-/, "").slice(0, 8);
const triageDs = await until(() => deliveriesOf(triageId), settledCount(7), 60_000);
const listenOf = (agentId: string) => find(triageDs, agentId);
check("an owner post in #general wakes every member's listen session, and the join adds a reply delivery", sorted(triageDs.filter((d) => d.kind === "listen").map((d) => d.agentId)) === sorted(CREW) && find(triageDs, "engineer", "reply") !== undefined, triageDs.map((d) => [d.agentId, d.kind, d.status]));
check("every delivery the post caused completed", triageDs.every((d) => d.status === "completed"), triageDs.map((d) => [d.agentId, d.kind, d.status, d.error]));
check("silent lands as the delivery's decision with its reason", listenOf("analyst")?.decision === "silent" && listenOf("analyst")?.reason === "Not my area", listenOf("analyst"));

const triageMsg = await getMessage(triageId);
check("react lands as the agent's reaction with the feeling's emoji", listenOf("critic")?.decision === "react" && triageMsg.reactions.some((r) => r.emoji === "👍" && sorted(r.actorIds) === sorted(["critic"])), { delivery: listenOf("critic"), reactions: triageMsg.reactions });

const replies = async () => (await getThread(triageId)).replies;
const plannerReply = (await until(replies, (rs) => rs.some((r) => r.actorId === "planner"))).find((r) => r.actorId === "planner") as ConversationMessage;
const plannerDs = await until(() => deliveriesOf(plannerReply.id), settledCount(5), 60_000);
check("reply posts the body in the thread as the agent and records it on the delivery", plannerReply.body.startsWith("Plan: split ingest") && plannerReply.parentId === triageId && listenOf("planner")?.responseMessageId === plannerReply.id, { plannerReply, delivery: listenOf("planner") });
check("the reply continues the chain at depth 1 with the replier in the ancestry, waking the others but not itself", plannerDs.every((d) => d.depth === 1 && sorted(d.ancestry) === sorted(["planner"])) && !plannerDs.some((d) => d.agentId === "planner"), plannerDs.map((d) => [d.agentId, d.depth, d.ancestry]));

const joinDelivery = find(triageDs, "engineer", "reply") as Delivery;
check("join completes the listen delivery and queues a reply delivery for the same message, depth and ancestry", listenOf("engineer")?.decision === "join" && joinDelivery.depth === 0 && joinDelivery.ancestry.length === 0 && joinDelivery.sessionId === `conv-${thread8}-engineer`, { listen: listenOf("engineer"), joinDelivery });
const engineerReply = (await until(replies, (rs) => rs.some((r) => r.actorId === "engineer"))).find((r) => r.actorId === "engineer") as ConversationMessage;
const engineerDs = await until(() => deliveriesOf(engineerReply.id), settledCount(5), 60_000);
check("the conversation session posts a threaded reply through channels, carrying its delivery id", engineerReply.body === "Joined: I can build the split today." && engineerReply.parentId === triageId && joinDelivery.responseMessageId === engineerReply.id, { engineerReply, joinDelivery });
check("the conversation's reply wakes the other members at depth 1", engineerDs.every((d) => d.depth === 1 && sorted(d.ancestry) === sorted(["engineer"])) && engineerDs.length === 5, engineerDs.map((d) => [d.agentId, d.depth, d.ancestry]));
check("a listen turn that never calls respond still completes, with no decision", listenOf("scout")?.status === "completed" && listenOf("scout")?.decision === null, listenOf("scout"));

const criticListen = await runOf(listenOf("critic")!.sessionId);
check("a listen delivery runs as its own listen session on the economy tier", criticListen?.record.kind === "listen" && criticListen.record.agentId === "critic" && criticListen.modelTier === "economy" && criticListen.messages[0]?.text.includes("#u4b-triage"), criticListen && { record: criticListen.record, tier: criticListen.modelTier });
const criticReq = requestFor("#u4b-triage", (r) => r.system.includes("You are Critic") && r.tools.includes("respond"));
check("listen mode offers respond and nothing else", JSON.stringify(criticReq?.tools) === JSON.stringify(["respond"]), criticReq?.tools);
check(
  "the listen system prompt carries the persona, the channel's name and purpose, and the rule that most messages need no reply",
  Boolean(criticReq?.system.startsWith("You are Critic") && criticReq.system.includes("listening in #general") && criticReq.system.includes(general.purpose) && criticReq.system.includes("Most messages need nothing from you")),
  criticReq?.system.slice(0, 300),
);
check("the listen turn starts with the message that woke the agent", Boolean(criticReq?.userTexts.length === 1 && criticReq.userTexts[0].includes(triage.message.body)), criticReq?.userTexts);
const leadReq = requestFor("#u4b-triage", (r) => r.system.startsWith("You are Kestrel") && r.tools.includes("respond"));
check("the lead listens with its own persona, names filled in", Boolean(leadReq?.system.includes("runs Tester's work")) && !leadReq?.system.includes("{{OWNER}}"), leadReq?.system.slice(0, 200));

const conv = await runOf(`conv-${thread8}-engineer`);
const convReq = requestFor("#u4b-triage", (r) => r.tools.includes("channels") && !r.tools.includes("read"));
check("a reply delivery runs as a conversation session on the balanced tier", conv?.record.kind === "conversation" && conv.record.agentId === "engineer" && conv.modelTier === "balanced", conv?.record);
check("conversation mode offers channels, issues and tasks, and no file tools", sorted(convReq?.tools ?? []) === sorted(["channels", "issues", "tasks"]), convReq?.tools);
check(
  "the conversation prompt carries the channel, the 600-character limit and NO_REPLY; the turn ends with the waking message",
  Boolean(convReq?.system.includes("a conversation in #general") && convReq.system.includes("600 characters") && convReq.system.includes("`NO_REPLY`") && convReq.userTexts.at(-1)?.split("This is the message that woke you:")[1]?.includes(triage.message.body)),
  convReq && { system: convReq.system.slice(-900), turn: convReq.userTexts.at(-1) },
);

// ---- a second delivery in the same thread reaches the same conversation session ----

const followup = await post(general.id, { body: "@engineer #u4b-followup when can you start?", parentId: triageId });
const followupDs = await until(() => deliveriesOf(followup.message.id), settledCount(6), 60_000);
const conv2 = await runOf(`conv-${thread8}-engineer`);
const turn2 = (await until(replies, (rs) => rs.some((r) => r.body.includes("I start tomorrow")))).find((r) => r.body.includes("I start tomorrow"));
check("a thread reply that @mentions the agent goes to the same conv-<thread8>-<agent> session", find(followupDs, "engineer", "reply")?.sessionId === `conv-${thread8}-engineer` && followupDs.every((d) => d.status === "completed"), followupDs.map((d) => [d.agentId, d.kind, d.sessionId, d.status]));
check("the session keeps its history: the second turn's model call sees both prompts", turn2?.body === "Turn 2: I start tomorrow." && conv2.sessionFile === conv.sessionFile && conv2.messages.filter((m) => m.role === "user").length === 2, { turn2: turn2?.body, files: [conv.sessionFile, conv2.sessionFile] });
const followReq = requestFor("#u4b-followup", (r) => r.tools.includes("channels") && !r.tools.includes("read"));
check("the second turn lists what's new in the thread since the agent's last turn", Boolean(followReq?.userTexts.at(-1)?.includes("since your last turn") && followReq.userTexts.at(-1)?.includes("Plan: split ingest")), followReq?.userTexts.at(-1));

// ---- idempotency: the same delivery twice runs once, also after a bridge restart ----

const lab = await createChannel("lab", ["critic"]);
const slow = await post(lab.id, { body: "Take your time on this one. #u4b-slow" });
const slowListen = slow.deliveries[0];
await until(() => runOf(slowListen.sessionId), (r) => r?.running === true, 20_000);
const payload: DeliveryPayload = {
  delivery: find(await deliveriesOf(slow.message.id), "critic") as Delivery,
  message: await getMessage(slow.message.id),
  channel: (await http<{ channel: Channel }>("GET", url(`/api/channels/${lab.id}`))).body.channel,
  recentMessages: (await http<{ messages: ConversationMessage[] }>("GET", url(`/api/channels/${lab.id}/messages`))).body.messages,
  workspace: { id: wsId, name: workspace.name, path: workspace.path },
};
const duplicate = await http("POST", BRIDGE_DELIVERIES, payload);
const slowDs = await until(() => deliveriesOf(slow.message.id), settledCount(1));
const slowRequests = () => stack.fakeRequests().filter((r) => (r.userTexts.at(-1) ?? "").includes("#u4b-slow")).length;
check("a repeat of a running delivery waits for the same turn and answers 200", duplicate.status === 200 && duplicate.body.ok === true && slowDs[0].status === "completed", { duplicate, slowDs });
check("the delivery's turn ran once", slowRequests() === 1 && (await runOf(slowListen.sessionId)).messages.filter((m) => m.role === "user").length === 1, slowRequests());
const started = Date.now();
const repeat = await http("POST", BRIDGE_DELIVERIES, payload);
check("a repeat of a settled delivery answers 200 at once without running", repeat.status === 200 && repeat.body.repeat === true && Date.now() - started < 1000 && slowRequests() === 1, repeat);
const malformed = await http("POST", BRIDGE_DELIVERIES, { ...payload, delivery: { ...payload.delivery, sessionId: "chat-123" } });
check("a malformed payload is refused with 400", malformed.status === 400 && String(malformed.body.error).includes("sessionId"), malformed);

await stack.restartBridge();
const afterRestart = await http("POST", BRIDGE_DELIVERIES, payload);
check("a settled delivery stays settled across a bridge restart", afterRestart.status === 200 && afterRestart.body.repeat === true && slowRequests() === 1, afterRestart);

const followup3 = await post(general.id, { body: "@engineer #u4b-followup and after the restart?", parentId: triageId });
await until(() => deliveriesOf(followup3.message.id), settledCount(6), 60_000);
const conv3 = await runOf(`conv-${thread8}-engineer`);
const turn3 = (await replies()).find((r) => r.body.startsWith("Turn 3"));
const convFile = readFileSync(conv3.sessionFile as string, "utf8");
check("after a restart the conversation resumes from its projection and session file", turn3?.body === "Turn 3: I start tomorrow." && conv3.sessionFile === conv.sessionFile && convFile.includes("#u4b-triage") && convFile.includes("after the restart?"), { turn3: turn3?.body, file: conv3.sessionFile });

// ---- the depth cap holds across agent replies ----

const relay = await createChannel("relay", []);
const relayRoot = await post(relay.id, { body: "@critic #u4b-relay planner engineer analyst scout" });
const relayChain = async () => {
  const { replies } = await getThread(relayRoot.message.id);
  return { replies, deliveries: await Promise.all([relayRoot.message, ...replies].map((m) => deliveriesOf(m.id))) };
};
const relayState = await until(relayChain, (s) => s.replies.length >= 4 && s.deliveries.flat().every(done), 60_000);
const relayReplies = relayState.replies;
const relayDs = relayState.deliveries;
const relayAll = relayDs.flat();
check("each agent post in the chain wakes the next @mention one level deeper", JSON.stringify(relayReplies.map((r) => r.actorId)) === JSON.stringify(["critic", "planner", "engineer", "analyst"]) && JSON.stringify(relayDs.slice(0, 4).map((ds) => ds.map((d) => [d.agentId, d.depth]))) === JSON.stringify([[["critic", 0]], [["planner", 1]], [["engineer", 2]], [["analyst", 3]]]), { replies: relayReplies.map((r) => [r.actorId, r.body]), deliveries: relayDs.map((ds) => ds.map((d) => [d.agentId, d.depth, d.ancestry])) });
check("the post at the cap is stored but wakes no one, so the fifth agent never runs", relayReplies.length === 4 && relayDs[4]?.length === 0 && relayReplies[3]?.body === "@scout #u4b-relay" && !relayAll.some((d) => d.agentId === "scout"), { last: relayReplies[3], deliveries: relayDs[4] });
check("the chain's ancestry grows with each agent that posted", JSON.stringify(find(relayDs[3], "analyst", "reply")?.ancestry) === JSON.stringify(["critic", "planner", "engineer"]) && relayAll.every((d) => d.status === "completed"), relayAll.map((d) => [d.agentId, d.ancestry, d.status]));

// ---- the lead posting from a chat ----

const chat: ChatSession = (await http("POST", url(`/api/workspaces/${wsId}/chats`), {})).body.chat;
const tap = await openStream(url(`/api/chats/${chat.id}/stream`));
async function turn(prompt: string): Promise<ToolCallBlock[]> {
  const from = tap.events.length;
  const sent = await http("POST", url(`/api/chats/${chat.id}/messages`), { prompt });
  if (sent.status !== 202) throw new Error(`send "${prompt}" failed: ${JSON.stringify(sent)}`);
  await tap.next((e: StreamEvent) => e.type === "run_end" && tap.events.indexOf(e) >= from, 30_000);
  const messages = (await http<{ chat: ChatSession }>("GET", url(`/api/chats/${chat.id}`))).body.chat.messages;
  return messages.filter((m) => m.role === "assistant").at(-1)?.tools ?? [];
}
const call = (toolName: string, args: Record<string, unknown>) => turn(`#u4b-call ${toolName} ${JSON.stringify(args)}`);
const topLevel = async (channelId: string) => (await http<{ messages: ConversationMessage[] }>("GET", url(`/api/channels/${channelId}/messages?limit=200`))).body.messages;

const leadPost = await call("channels", { action: "post", channel: "general", body: "Morning, crew. Standup at ten." });
const standup = (await topLevel(general.id)).find((m) => m.body === "Morning, crew. Standup at ten.");
const standupDs = standup ? await until(() => deliveriesOf(standup.id), settledCount(5), 60_000) : [];
check("the lead's channels post from a chat lands in #general as the lead", standup?.actorKind === "agent" && standup.actorId === "main" && leadPost[0]?.result?.startsWith("Posted in #general") === true, { standup, tool: leadPost[0] });
check(
  "it carries no delivery id, so it starts a chain at depth 1 and wakes every other member",
  sorted(standupDs.map((d) => d.agentId)) === sorted(CREW.filter((a) => a !== "main")) && standupDs.every((d) => d.kind === "listen" && d.depth === 1 && sorted(d.ancestry) === sorted(["main"]) && d.status === "completed"),
  standupDs.map((d) => [d.agentId, d.kind, d.depth, d.ancestry, d.status]),
);

// ---- the 600-character cap: a refused body becomes a tool error the agent can act on ----

const long = await post(lab.id, { body: "Summarize the run for me. #u4b-long" });
const longDs = await until(() => deliveriesOf(long.message.id), settledCount(1), 30_000);
const longThread = await until(() => getThread(long.message.id), (t) => t.replies.length > 0);
const longReqs = stack.fakeRequests().filter((r) => (r.userTexts.at(-1) ?? "").includes("#u4b-long") && r.tools.includes("respond"));
check("respond refuses a reply over 600 characters and says why", longReqs.some((r) => toolResults(r).some((t) => t.includes("600 characters"))), longReqs.map((r) => toolResults(r)));
check("after the refusal the agent retries with a shorter reply, which lands", longDs[0].decision === "reply" && longThread.replies.length === 1 && longThread.replies[0].body === "Short version: it works." && longThread.replies[0].actorId === "critic", { delivery: longDs[0], replies: longThread.replies });

const longPost = await turn("#u4b-long-post general");
check("kestrel-api's refusal of an over-600-character channels post comes back as a tool error", longPost[0]?.name === "channels" && longPost[0].isError === true && Boolean(longPost[0].result?.includes("600 characters")), longPost[0]);
check("the lead retries and the shorter post lands", longPost[1]?.isError !== true && (await topLevel(general.id)).some((m) => m.actorId === "main" && m.body === "Short version: the loader is fixed.") && !(await topLevel(general.id)).some((m) => m.body.startsWith("yyyy")), longPost.map((t) => [t.name, t.isError, t.result?.slice(0, 80)]));

// ---- respond answers once per turn ----

const twice = await post(lab.id, { body: "Quick ping. #u4b-twice" });
const twiceDs = await until(() => deliveriesOf(twice.message.id), settledCount(1), 30_000);
// The first respond completes the delivery while the turn goes on, so wait for the model to see the refused second call.
const twiceRequests = () => stack.fakeRequests().filter((r) => (r.userTexts.at(-1) ?? "").includes("#u4b-twice"));
const twiceReq = (await until(async () => twiceRequests(), (rs) => rs.some((r) => toolResults(r).some((t) => t.includes("already answered"))), 15_000)).at(-1);
check("a second respond in the same turn is refused and changes nothing", twiceDs[0].decision === "silent" && (await getMessage(twice.message.id)).reactions.length === 0 && Boolean(twiceReq && toolResults(twiceReq).some((t) => t.includes("already answered"))), { delivery: twiceDs[0], results: twiceReq && toolResults(twiceReq) });

// ---- channels and issues actions, from the lead's chat ----

const created = await call("channels", { action: "create", name: "ops", purpose: "Ops talk", members: ["engineer"] });
const ops = (await channelsList()).find((c) => c.name === "ops");
check("channels create makes the channel with the members given", ops?.purpose === "Ops talk" && sorted(ops.memberIds) === sorted(["engineer"]) && created[0]?.isError !== true, { ops, tool: created[0] });
await call("channels", { action: "add_member", channel: "ops", agent: "scout" });
await call("channels", { action: "remove_member", channel: "#ops", agent: "engineer" });
await call("channels", { action: "update", channel: "ops", purpose: "Ops and deploys" });
const opsAfter = (await channelsList()).find((c) => c.name === "ops");
check("add_member, remove_member and update resolve the channel by name", sorted(opsAfter?.memberIds ?? []) === sorted(["scout"]) && opsAfter?.purpose === "Ops and deploys", opsAfter);
const read = await call("channels", { action: "read", channel: "general" });
const search = await call("channels", { action: "search", q: "Standup" });
const threadView = await call("channels", { action: "thread", message_id: triageId });
check("read, search and thread show messages with their ids and authors", Boolean(read[0]?.result?.includes("Morning, crew.") && search[0]?.result?.includes(standup?.id ?? "?") && threadView[0]?.result?.includes("Joined: I can build") && threadView[0].result.includes("(@engineer)")), [read[0]?.result?.slice(0, 200), search[0]?.result?.slice(0, 200), threadView[0]?.result?.slice(0, 300)]);
await call("channels", { action: "react", message_id: triageId, feeling: "celebrate" });
const reacted = await getMessage(triageId);
await call("channels", { action: "unreact", message_id: triageId, feeling: "celebrate" });
const unreacted = await getMessage(triageId);
check("react and unreact add and remove the lead's reaction", reacted.reactions.some((r) => r.emoji === "🎉" && r.actorIds.includes("main")) && !unreacted.reactions.some((r) => r.emoji === "🎉"), { reacted: reacted.reactions, unreacted: unreacted.reactions });
const pin = await call("channels", { action: "pin", message_id: triageId });
const missing = await call("channels", { action: "read", channel: "nowhere" });
check("actions kestrel-api lacks, and unknown channels, are clear tool errors", pin[0]?.isError === true && Boolean(pin[0].result?.includes("isn't built")) && missing[0]?.isError === true && Boolean(missing[0].result?.includes("#general")), [pin[0]?.result, missing[0]?.result]);
await call("channels", { action: "archive", channel: "ops" });
check("archive archives the channel", Boolean((await channelsList()).find((c) => c.name === "ops")?.archivedAt));

await call("issues", { action: "create_project", key: "ops", name: "Operations" });
const filed = await call("issues", { action: "create", title: "Fix the loader", project: "OPS", delegate_id: "engineer" });
await call("issues", { action: "comment", issue: "ops-1", body: "Looking now." });
await call("issues", { action: "update", issue: "OPS-1", status: "in_progress" });
const issues = (await http<{ issues: Issue[] }>("GET", url(`/api/workspaces/${wsId}/issues`))).body.issues;
const ops1 = issues.find((i) => i.key === "OPS-1");
const ops1Full = ops1 ? (await http<{ issue: Issue; comments: ConversationMessage[] }>("GET", url(`/api/issues/${ops1.id}`))).body : null;
check("issues create files the issue in the project, assigned, under the project's key", filed[0]?.result?.startsWith("Filed OPS-1") === true && ops1?.assigneeId === "engineer" && Boolean(ops1?.projectId), { tool: filed[0], ops1 });
check("comment and update resolve issue keys in any case, and the comment is the agent's", ops1?.status === "in_progress" && ops1Full?.comments.length === 1 && ops1Full.comments[0].actorId === "main" && ops1Full.comments[0].body === "Looking now.", ops1Full);
const got = await call("issues", { action: "get", issue: "OPS-1" });
const listed = await call("issues", { action: "list", status: "in_progress" });
const del = await call("issues", { action: "delete", issue: "OPS-1" });
check("get shows the comments, list filters, and unbuilt actions are tool errors", Boolean(got[0]?.result?.includes("Looking now.") && listed[0]?.result?.includes("OPS-1 [in_progress]") && del[0]?.isError === true), [got[0]?.result, listed[0]?.result, del[0]?.result]);

tap.close();
// ---- a plain-text answer to an @mention still reaches the thread ----

const plain = await post(lab.id, { body: "@engineer is the loader fine? #u4b-plain" });
await until(() => deliveriesOf(plain.message.id), (ds) => ds.some((d) => d.agentId === "engineer" && d.kind === "reply" && done(d)), 30_000);
const plainThread = await until(() => getThread(plain.message.id), (t) => t.replies.length > 0, 10_000);
const plainReply = find(await deliveriesOf(plain.message.id), "engineer", "reply");
check(
  "an @mentioned agent that answers in plain text gets that answer posted as its threaded reply",
  plainThread.replies.length === 1 && plainThread.replies[0].actorId === "engineer" && plainThread.replies[0].body === "Plain answer: the loader is fine." && plainReply?.responseMessageId === plainThread.replies[0].id,
  { replies: plainThread.replies, delivery: plainReply },
);
const quiet = await post(lab.id, { body: "@engineer thanks, that is all #u4b-noreply" });
await until(() => deliveriesOf(quiet.message.id), (ds) => ds.some((d) => d.agentId === "engineer" && d.kind === "reply" && done(d)), 30_000);
await new Promise((r) => setTimeout(r, 500));
check("an agent that ends its turn with NO_REPLY posts nothing", (await getThread(quiet.message.id)).replies.length === 0, await getThread(quiet.message.id));

await finish();
