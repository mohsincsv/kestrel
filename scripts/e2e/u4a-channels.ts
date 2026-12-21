// U4a: channels, deliveries and issues in kestrel-api's SQLite store. A stub bridge receives every delivery
// and answers the way the U4b bridge will (respond, a thread post, or an HTTP failure), scripted by #markers.
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Channel, ConversationMessage, Delivery, DeliveryPayload, Issue, IssueProject, Workspace } from "../../shared/types.js";
import { check, finish, http, makeWorkspace, startStack } from "./harness.js";

const CREW = ["analyst", "critic", "engineer", "main", "planner", "scout"];
const TRIAGE: Record<string, Record<string, string>> = {
  critic: { decision: "react", feeling: "agree" },
  planner: { decision: "reply", body: "Plan: split it into ingest and scoring." },
  engineer: { decision: "join", reason: "I can build it" },
  analyst: { decision: "silent", reason: "not my area" },
};

const received: DeliveryPayload[] = [];
const timesSeen = new Map<string, number>();
const held: ServerResponse[] = [];
let api = "";

const stub = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const payload = JSON.parse(Buffer.concat(chunks).toString()) as DeliveryPayload;
  const { delivery, message, channel } = payload;
  received.push(payload);
  const n = (timesSeen.get(delivery.id) ?? 0) + 1;
  timesSeen.set(delivery.id, n);
  if (message.body.includes("#flaky") && n === 1) return void req.socket.destroy();
  if (message.body.includes("#flaky") && n === 2) return void res.writeHead(404).end();
  if (message.body.includes("#down")) return void res.writeHead(404).end("no such route");
  if (message.body.includes("#reject")) return void res.writeHead(400).end("bad delivery");
  if (message.body.includes("#hang") && n === 1) return void held.push(res);
  if (message.body.includes("#triage") && delivery.kind === "listen" && TRIAGE[delivery.agentId]) {
    await http("POST", `${api}/api/messages/${message.id}/respond`, { agentId: delivery.agentId, deliveryId: delivery.id, ...TRIAGE[delivery.agentId] });
  }
  if (message.body.includes("#triage") && delivery.kind === "reply" && delivery.agentId === "engineer") {
    await http("POST", `${api}/api/channels/${channel.id}/messages`, { actorKind: "agent", actorId: "engineer", parentId: message.id, deliveryId: delivery.id, body: "Joined: I can build that today." });
  }
  res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
});
await new Promise<void>((done) => stub.listen(0, "127.0.0.1", done));

Object.assign(process.env, {
  KESTREL_DELIVERY_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}/internal/deliveries`,
  KESTREL_DISPATCH_INTERVAL_MS: "50",
  KESTREL_DISPATCH_BACKOFF_MS: "50",
  KESTREL_DISPATCH_MAX_ATTEMPTS: "4",
  KESTREL_DISPATCH_CONCURRENCY: "4",
});
const stack = await startStack();
api = stack.api;
const url = (path: string) => `${api}${path}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sorted = (xs: string[]) => JSON.stringify([...xs].sort());

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await sleep(50);
    value = await read();
  }
  return value;
}
const deliveriesOf = async (messageId: string) => (await http<{ deliveries: Delivery[] }>("GET", url(`/api/messages/${messageId}/deliveries`))).body.deliveries;
const settled = (n: number) => (ds: Delivery[]) => ds.length === n && ds.every((d) => d.status === "completed" || d.status === "failed");
const byAgent = (ds: Delivery[], agentId: string, kind = "listen") => ds.find((d) => d.agentId === agentId && d.kind === kind) as Delivery;
const post = (channelId: string, body: Record<string, unknown>) =>
  http<{ message: ConversationMessage; deliveries: Delivery[]; error?: string }>("POST", url(`/api/channels/${channelId}/messages`), body);
const getMessage = async (id: string) => (await http<{ message: ConversationMessage }>("GET", url(`/api/messages/${id}`))).body.message;
const getThread = async (id: string) => (await http<{ root: ConversationMessage; replies: ConversationMessage[] }>("GET", url(`/api/messages/${id}/thread`))).body;

const wsDir = makeWorkspace({ "README.md": "channels test\n" });
const workspace: Workspace = (await http("POST", url("/api/workspaces"), { path: wsDir })).body.workspace;
const wsId = workspace.id;
const listChannels = async (archived = false) =>
  (await http<{ channels: Channel[] }>("GET", url(`/api/workspaces/${wsId}/channels${archived ? "?archived=true" : ""}`))).body.channels;

const channels = await listChannels();
const general = channels.find((c) => c.isGeneral) as Channel;
check("#general exists once per workspace with the whole crew as members", channels.length === 1 && general?.name === "general" && sorted(general.memberIds) === sorted(CREW), channels);
check("listing again does not duplicate #general", (await listChannels()).length === 1);

const mention = await post(general.id, { body: "@critic and @Kestrel, can you check the numbers?" });
const mentionDs = mention.body.deliveries;
check("human post resolves @id and the lead's name to roster ids", mention.status === 201 && sorted(mention.body.message.mentions) === sorted(["critic", "main"]), mention.body.message);
check(
  "human post: reply deliveries for @mentioned agents, listen for every other member, at depth 0 with no ancestry",
  mentionDs.length === 6 &&
    sorted(mentionDs.filter((d) => d.kind === "reply").map((d) => d.agentId)) === sorted(["critic", "main"]) &&
    sorted(mentionDs.filter((d) => d.kind === "listen").map((d) => d.agentId)) === sorted(["analyst", "engineer", "planner", "scout"]) &&
    mentionDs.every((d) => d.depth === 0 && d.ancestry.length === 0 && d.status === "pending"),
  mentionDs,
);
const thread8 = mention.body.message.id.replace(/^msg-/, "").slice(0, 8);
check(
  "session ids follow listen-<uuid> and conv-<thread8>-<agent>",
  byAgent(mentionDs, "critic", "reply").sessionId === `conv-${thread8}-critic` && /^listen-[0-9a-f-]{36}$/.test(byAgent(mentionDs, "scout").sessionId),
  mentionDs.map((d) => d.sessionId),
);

const mentionDone = await until(() => deliveriesOf(mention.body.message.id), settled(6));
check("dispatcher marks each delivery completed once the bridge answers 200", mentionDone.every((d) => d.status === "completed" && d.attempts === 1), mentionDone);
const criticPayload = received.find((p) => p.delivery.agentId === "critic" && p.message.id === mention.body.message.id);
check(
  "the bridge receives delivery, message, channel with members, recent messages ending at the message, and workspace",
  criticPayload?.delivery.kind === "reply" &&
    criticPayload.delivery.status === "running" &&
    criticPayload.message.body.startsWith("@critic") &&
    criticPayload.channel.id === general.id &&
    criticPayload.channel.memberIds.length === 6 &&
    criticPayload.recentMessages.at(-1)?.id === mention.body.message.id &&
    JSON.stringify(criticPayload.workspace) === JSON.stringify({ id: wsId, name: workspace.name, path: workspace.path }),
  criticPayload,
);

const triage = await post(general.id, { body: "Should we split the pipeline? #triage" });
const triageId = triage.body.message.id;
const triageDs = await until(() => deliveriesOf(triageId), settled(7));
const triageThread = await until(() => getThread(triageId), (t) => t.replies.length === 2);
const triageMsg = await getMessage(triageId);
const analyst = byAgent(triageDs, "analyst");
check("respond silent completes the delivery and records decision and reason", analyst?.status === "completed" && analyst.decision === "silent" && analyst.reason === "not my area", analyst);
check(
  "respond react adds the agent's reaction to the message",
  byAgent(triageDs, "critic").decision === "react" && triageMsg.reactions.some((r) => r.emoji === "👍" && sorted(r.actorIds) === sorted(["critic"])),
  { reactions: triageMsg.reactions, critic: byAgent(triageDs, "critic") },
);
const plannerReply = triageThread.replies.find((m) => m.actorId === "planner");
check(
  "respond reply posts a threaded reply as the agent and links it to the delivery",
  plannerReply?.actorKind === "agent" && plannerReply.parentId === triageId && byAgent(triageDs, "planner").responseMessageId === plannerReply.id,
  { plannerReply, planner: byAgent(triageDs, "planner") },
);
const replyDs = plannerReply ? await deliveriesOf(plannerReply.id) : [];
check(
  "an agent's reply reaches the other members at depth 1 with the author in the ancestry",
  replyDs.length === 5 && !replyDs.some((d) => d.agentId === "planner") && replyDs.every((d) => d.kind === "listen" && d.depth === 1 && sorted(d.ancestry) === sorted(["planner"])),
  replyDs,
);
const engineerReply = byAgent(triageDs, "engineer", "reply");
check(
  "respond join completes the listen delivery and queues a reply delivery that the bridge then receives",
  byAgent(triageDs, "engineer").decision === "join" &&
    engineerReply?.status === "completed" &&
    engineerReply.depth === 0 &&
    engineerReply.sessionId === `conv-${triageId.replace(/^msg-/, "").slice(0, 8)}-engineer` &&
    received.some((p) => p.delivery.id === engineerReply.id),
  triageDs,
);
const engineerPost = triageThread.replies.find((m) => m.actorId === "engineer");
check("the joined agent's thread post is recorded as its reply delivery's answer", Boolean(engineerPost) && engineerReply?.responseMessageId === engineerPost?.id, { engineerPost, engineerReply });
check("members that never call respond are completed by the dispatcher with no decision", byAgent(triageDs, "scout").status === "completed" && byAgent(triageDs, "scout").decision === null);
const again = await http("POST", url(`/api/messages/${triageId}/respond`), { agentId: "analyst", deliveryId: analyst.id, decision: "silent" });
check("a delivery takes one respond; a second gets 409", again.status === 409, again);
const wrongAgent = await http("POST", url(`/api/messages/${triageId}/respond`), { agentId: "critic", deliveryId: analyst.id, decision: "silent" });
check("respond with another agent's delivery is refused", wrongAgent.status === 400, wrongAgent);
const noFeeling = await http("POST", url(`/api/messages/${triageId}/respond`), { agentId: "critic", deliveryId: byAgent(triageDs, "critic").id, decision: "react" });
check("respond react without a feeling is refused at the boundary", noFeeling.status === 400, noFeeling);

const loop = await http<{ channel: Channel }>("POST", url(`/api/workspaces/${wsId}/channels`), { name: "Loop Test", purpose: "chains", members: ["critic", "planner", "engineer", "analyst"] });
const loopId = loop.body.channel.id;
check("a channel is created with a slug name and the members given", loop.status === 201 && loop.body.channel.name === "loop-test" && loop.body.channel.memberIds.length === 4, loop.body);
const h = await post(loopId, { body: "@critic kick this off" });
const c1 = await post(loopId, { actorKind: "agent", actorId: "critic", parentId: h.body.message.id, deliveryId: byAgent(h.body.deliveries, "critic", "reply").id, body: "@planner over to you" });
check(
  "depth 1: everyone but the author hears the agent's post; the @mention gets reply",
  sorted(c1.body.deliveries.map((d) => `${d.agentId}:${d.kind}`)) === sorted(["planner:reply", "engineer:listen", "analyst:listen"]) &&
    c1.body.deliveries.every((d) => d.depth === 1 && JSON.stringify(d.ancestry) === JSON.stringify(["critic"])),
  c1.body.deliveries,
);
const stolen = await post(loopId, { actorKind: "agent", actorId: "planner", deliveryId: byAgent(h.body.deliveries, "critic", "reply").id, body: "not mine" });
check("an agent cannot post under another agent's delivery", stolen.status === 400, stolen.body);
const p1 = await post(loopId, { actorKind: "agent", actorId: "planner", parentId: c1.body.message.id, deliveryId: byAgent(c1.body.deliveries, "planner", "reply").id, body: "@critic what do you think? @engineer build it" });
check(
  "depth 2: an agent already in the ancestry is never targeted again, even when @mentioned",
  sorted(p1.body.deliveries.map((d) => `${d.agentId}:${d.kind}`)) === sorted(["engineer:reply", "analyst:listen"]) &&
    p1.body.deliveries.every((d) => d.depth === 2 && JSON.stringify(d.ancestry) === JSON.stringify(["critic", "planner"])),
  p1.body.deliveries,
);
check("thread replies stay one level deep under the root", p1.body.message.parentId === h.body.message.id, p1.body.message);
const e1 = await post(loopId, { actorKind: "agent", actorId: "engineer", parentId: h.body.message.id, deliveryId: byAgent(p1.body.deliveries, "engineer", "reply").id, body: "Built. @analyst numbers?" });
check(
  "depth 3 (the cap) is still delivered, to the one agent not yet in the chain",
  sorted(e1.body.deliveries.map((d) => `${d.agentId}:${d.kind}`)) === sorted(["analyst:reply"]) && e1.body.deliveries[0]?.depth === 3,
  e1.body.deliveries,
);
const a1 = await post(loopId, { actorKind: "agent", actorId: "analyst", parentId: h.body.message.id, deliveryId: byAgent(e1.body.deliveries, "analyst", "reply").id, body: "@critic @planner numbers look fine" });
check("past the depth cap an agent post creates no deliveries", a1.status === 201 && a1.body.deliveries.length === 0, a1.body);

const renamed = await http<{ channel: Channel }>("PATCH", url(`/api/channels/${loopId}`), { purpose: "loop guard chains" });
const added = await http<{ channel: Channel }>("POST", url(`/api/channels/${loopId}/members`), { agentId: "scout" });
const removed = await http<{ channel: Channel }>("DELETE", url(`/api/channels/${loopId}/members/critic`));
check(
  "channel purpose updates and members can be added and removed",
  renamed.body.channel.purpose === "loop guard chains" && added.body.channel.memberIds.includes("scout") && !removed.body.channel.memberIds.includes("critic"),
  removed.body,
);
const generalArchive = await http("POST", url(`/api/channels/${general.id}/archive`));
const generalLeave = await http("DELETE", url(`/api/channels/${general.id}/members/critic`));
check("#general can be neither archived nor left", generalArchive.status === 400 && generalLeave.status === 400, { generalArchive, generalLeave });
const archived = await http<{ channel: Channel }>("POST", url(`/api/channels/${loopId}/archive`));
const postArchived = await post(loopId, { body: "anyone?" });
check(
  "an archived channel drops out of the default list and refuses posts",
  Boolean(archived.body.channel.archivedAt) && !(await listChannels()).some((c) => c.id === loopId) && (await listChannels(true)).some((c) => c.id === loopId) && postArchived.status === 409,
  postArchived,
);

const reacted = await http<{ message: ConversationMessage }>("POST", url(`/api/messages/${triageId}/react`), { emoji: "🔥" });
await http("POST", url(`/api/messages/${triageId}/react`), { emoji: "🔥" });
const twice = await getMessage(triageId);
const unreacted = await http<{ message: ConversationMessage }>("POST", url(`/api/messages/${triageId}/unreact`), { emoji: "🔥" });
check(
  "the owner's react is idempotent and unreact removes it",
  reacted.body.message.reactions.some((r) => r.emoji === "🔥") && twice.reactions.filter((r) => r.emoji === "🔥").flatMap((r) => r.actorIds).length === 1 && !unreacted.body.message.reactions.some((r) => r.emoji === "🔥"),
  twice.reactions,
);
const search = await http<{ messages: ConversationMessage[] }>("GET", url(`/api/workspaces/${wsId}/messages/search?q=${encodeURIComponent("split the pipeline")}`));
check("search finds messages by body text", search.body.messages.some((m) => m.id === triageId), search.body);
const history = await http<{ messages: ConversationMessage[] }>("GET", url(`/api/channels/${general.id}/messages`));
check("channel read lists top-level messages oldest first with reply counts", JSON.stringify(history.body.messages.map((m) => m.id)) === JSON.stringify([mention.body.message.id, triageId]) && history.body.messages[1].replyCount === 2, history.body.messages);

const ops = (await http<{ channel: Channel }>("POST", url(`/api/workspaces/${wsId}/channels`), { name: "ops", members: ["scout"] })).body.channel;
const flaky = await post(ops.id, { body: "retry me #flaky" });
const flakyD = (await until(() => deliveriesOf(flaky.body.message.id), settled(1)))[0];
check("a dropped connection and a 404 are retried with backoff until the bridge accepts", flakyD.status === "completed" && flakyD.attempts === 3 && timesSeen.get(flakyD.id) === 3, flakyD);
const down = await post(ops.id, { body: "nobody home #down" });
const downD = (await until(() => deliveriesOf(down.body.message.id), settled(1)))[0];
check("a delivery that keeps getting 404 is marked failed at the attempts cap", downD.status === "failed" && downD.attempts === 4 && downD.error?.includes("404") === true, downD);
const rejected = await post(ops.id, { body: "malformed #reject" });
const rejectedD = (await until(() => deliveriesOf(rejected.body.message.id), settled(1)))[0];
check("a 400 from the bridge fails the delivery without retrying", rejectedD.status === "failed" && rejectedD.attempts === 1 && rejectedD.error?.includes("400") === true, rejectedD);

const agent600 = await post(general.id, { actorKind: "agent", actorId: "scout", body: "y".repeat(601) });
const human601 = await post(ops.id, { body: `${"z".repeat(601)}` });
check("agent posts over 600 characters are refused; the owner's are not", agent600.status === 400 && human601.status === 201, { agent600: agent600.body.error, human: human601.status });

const issue = await http<{ issue: Issue }>("POST", url(`/api/workspaces/${wsId}/issues`), { title: "Pin the model versions", body: "Record exact ids.", assigneeId: "engineer" });
const project = await http<{ project: IssueProject }>("POST", url(`/api/workspaces/${wsId}/issue-projects`), { key: "exp", name: "Experiments" });
const pilot = await http<{ issue: Issue }>("POST", url(`/api/workspaces/${wsId}/issues`), { title: "Pilot run", projectId: project.body.project?.id, status: "backlog" });
const second = await http<{ issue: Issue }>("POST", url(`/api/workspaces/${wsId}/issues`), { title: "Write the analysis plan" });
check(
  "issues get workspace keys, or the project's key, with todo as the default status",
  issue.status === 201 && issue.body.issue.key === "KES-1" && issue.body.issue.status === "todo" && pilot.body.issue?.key === "EXP-1" && second.body.issue?.key === "KES-2",
  [issue.body, pilot.body, second.body],
);
const listIssues = async (query: string) => (await http<{ issues: Issue[] }>("GET", url(`/api/workspaces/${wsId}/issues?${query}`))).body.issues.map((i) => i.key);
check(
  "issues filter by status, assignee, project and text",
  sorted(await listIssues("status=backlog")) === sorted(["EXP-1"]) &&
    sorted(await listIssues("assigneeId=engineer")) === sorted(["KES-1"]) &&
    sorted(await listIssues(`projectId=${project.body.project.id}`)) === sorted(["EXP-1"]) &&
    sorted(await listIssues("q=analysis")) === sorted(["KES-2"]),
);
const updated = await http<{ issue: Issue }>("PATCH", url(`/api/issues/${issue.body.issue.id}`), { status: "in_progress", assigneeId: null });
check("an issue update changes status and clears the assignee", updated.body.issue.status === "in_progress" && updated.body.issue.assigneeId === null && updated.body.issue.title === "Pin the model versions", updated.body);
const badStatus = await http("PATCH", url(`/api/issues/${issue.body.issue.id}`), { status: "shipped" });
const badAssignee = await http("POST", url(`/api/workspaces/${wsId}/issues`), { title: "x", assigneeId: "nobody" });
check("unknown statuses and assignees are refused", badStatus.status === 400 && badAssignee.status === 400, { badStatus, badAssignee });
await http("POST", url(`/api/issues/${issue.body.issue.id}/comments`), { body: "Use the dated model ids." });
const agentComment = await http("POST", url(`/api/issues/${issue.body.issue.id}/comments`), { actorKind: "agent", actorId: "critic", body: "Check the vendor changelog too." });
const longComment = await http("POST", url(`/api/issues/${issue.body.issue.id}/comments`), { actorKind: "agent", actorId: "critic", body: "c".repeat(601) });
const fetched = await http<{ issue: Issue; comments: ConversationMessage[] }>("GET", url(`/api/issues/${issue.body.issue.id}`));
check(
  "issue comments from the owner and agents come back in order; agent comments obey the 600 cap",
  agentComment.status === 201 && longComment.status === 400 && JSON.stringify(fetched.body.comments.map((c) => c.actorId)) === JSON.stringify(["owner", "critic"]),
  fetched.body,
);

const hang = await post(ops.id, { body: "slow one #hang" });
await http("POST", url(`/api/channels/${ops.id}/members`), { agentId: "analyst" });
const hangMsg = hang.body.message.id;
const hold = await post(ops.id, { body: "hold this #hang" });
const holdD = (await until(() => deliveriesOf(hold.body.message.id), (ds) => ds.length === 2 && ds.every((d) => d.status === "running")));
const scoutHang = (await until(() => deliveriesOf(hangMsg), (ds) => ds[0]?.status === "running"))[0];
const tooLong = await http("POST", url(`/api/messages/${hangMsg}/respond`), { agentId: "scout", deliveryId: scoutHang.id, decision: "reply", body: "r".repeat(601) });
const stillRunning = (await deliveriesOf(hangMsg))[0];
const exact = await http<{ reply: ConversationMessage; delivery: Delivery }>("POST", url(`/api/messages/${hangMsg}/respond`), {
  agentId: "scout",
  deliveryId: scoutHang.id,
  decision: "reply",
  body: "r".repeat(600),
});
check(
  "respond reply over 600 characters is refused and leaves the delivery open; exactly 600 posts",
  tooLong.status === 400 && stillRunning.status === "running" && exact.status === 200 && exact.body.reply.body.length === 600 && exact.body.delivery.status === "completed",
  { tooLong, stillRunning, exact: exact.status },
);

const heldIds = holdD.map((d) => d.id);
await stack.restartApi();
const afterChannels = await listChannels(true);
const afterGeneral = afterChannels.find((c) => c.isGeneral);
check(
  "channels, members, messages, reactions and threads survive an API restart without a second #general",
  afterChannels.filter((c) => c.isGeneral).length === 1 && afterGeneral?.id === general.id && sorted(afterGeneral.memberIds) === sorted(CREW) && afterChannels.length === 3 &&
    (await getMessage(triageId)).reactions.some((r) => r.emoji === "👍") && (await getThread(triageId)).replies.length === 2,
  afterChannels,
);
const afterIssue = await http<{ issue: Issue; comments: ConversationMessage[] }>("GET", url(`/api/issues/${issue.body.issue.id}`));
check("issues and their comments survive the restart", afterIssue.body.issue?.status === "in_progress" && afterIssue.body.comments.length === 2, afterIssue.body);
const resent = await until(() => deliveriesOf(hold.body.message.id), settled(2));
check(
  "deliveries claimed when the API stopped are dispatched again after the restart and complete",
  resent.every((d) => d.status === "completed" && heldIds.includes(d.id) && timesSeen.get(d.id) === 2),
  { resent, seen: heldIds.map((id) => timesSeen.get(id)) },
);
const fresh = await post(general.id, { body: "back after the restart" });
check("new posts after the restart are delivered", (await until(() => deliveriesOf(fresh.body.message.id), settled(6))).every((d) => d.status === "completed"));

for (const res of held) res.destroy();
stub.close();
await finish();
