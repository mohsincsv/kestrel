import { type ErrorRequestHandler, type Request, Router } from "express";
import { z } from "zod";
import type { Feeling, Workspace } from "../../shared/types.js";
import { getWorkspace } from "../store.js";
import {
  type Actor,
  addMember,
  addReaction,
  archiveChannel,
  createChannel,
  ensureGeneral,
  FEELING_EMOJI,
  getChannel,
  getMessage,
  isCrewMember,
  listChannels,
  listTopLevel,
  OWNER,
  postFeedNote,
  removeMember,
  removeReaction,
  searchMessages,
  thread,
  updateChannel,
} from "./conversations.js";
import { ApiError } from "./db.js";
import { deliveriesFor, postToChannel, respond } from "./deliveries.js";
import { commentOnIssue, createIssue, createProject, getIssue, ISSUE_STATUSES, issueComments, listIssues, listProjects, updateIssue } from "./issues.js";
import { TRIGGER_NAME } from "../../shared/triggers.js";
import { triggerFeed, unanswered, wake } from "./triggers.js";

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value ?? {});
  if (!result.success) throw new ApiError(400, result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return result.data;
}

const crewId = z.string().refine(isCrewMember, { message: "not a crew member" });
const feeling = z.enum(Object.keys(FEELING_EMOJI) as [Feeling, ...Feeling[]]);
const issueStatus = z.enum(ISSUE_STATUSES);
const limit = (fallback: number) => z.coerce.number().int().min(1).max(200).default(fallback);

/** Who is acting: the owner unless the body says an agent is. */
const actor = z
  .object({ actorKind: z.enum(["human", "agent"]).default("human"), actorId: z.string().optional() })
  .transform((a, ctx): Actor => {
    if (a.actorKind === "human") return OWNER;
    if (!a.actorId || !isCrewMember(a.actorId)) {
      ctx.addIssue({ code: "custom", path: ["actorId"], message: "an agent actorId must name a crew member" });
      return z.NEVER;
    }
    return { kind: "agent", id: a.actorId };
  });

const reaction = z
  .object({ emoji: z.string().trim().min(1).max(32).optional(), feeling: feeling.optional() })
  .refine((r) => Boolean(r.emoji) !== Boolean(r.feeling), { message: "give exactly one of emoji or feeling" })
  .transform((r) => r.emoji ?? FEELING_EMOJI[r.feeling as Feeling]);

const respondCommon = { agentId: crewId, deliveryId: z.string().min(1), reason: z.string().max(120).optional() };
const respondBody = z.discriminatedUnion("decision", [
  z.object({ ...respondCommon, decision: z.literal("silent") }),
  z.object({ ...respondCommon, decision: z.literal("react"), feeling }),
  z.object({ ...respondCommon, decision: z.literal("reply"), body: z.string().min(1) }),
  z.object({ ...respondCommon, decision: z.literal("join") }),
]);

const issueFields = {
  title: z.string().trim().min(1).max(300),
  body: z.string().max(32_000),
  status: issueStatus,
  assigneeId: crewId.nullable(),
  projectId: z.string().nullable(),
};

function workspaceOf(req: Request): Workspace {
  const ws = getWorkspace(String(req.params.wid));
  if (!ws) throw new ApiError(404, "Workspace not found");
  return ws;
}

const id = (req: Request, key: string): string => String(req.params[key]);

export const commsRouter = Router();
const r = commsRouter;


r.get("/api/workspaces/:wid/channels", (req, res) => {
  const ws = workspaceOf(req);
  ensureGeneral(ws.id);
  res.json({ channels: listChannels(ws.id, req.query.archived === "true") });
});

r.post("/api/workspaces/:wid/channels", (req, res) => {
  const ws = workspaceOf(req);
  const input = parse(
    z.object({ name: z.string(), purpose: z.string().max(1000).optional(), kind: z.enum(["public", "private"]).optional(), members: z.array(crewId).optional() }),
    req.body,
  );
  ensureGeneral(ws.id);
  res.status(201).json({ channel: createChannel(ws.id, input) });
});

r.post("/api/workspaces/:wid/feed-notes", (req, res) => {
  const ws = workspaceOf(req);
  const { body } = parse(z.object({ body: z.string() }), req.body);
  res.status(201).json({ message: postFeedNote(ws.id, body) });
});

r.get("/api/channels/:cid", (req, res) => {
  res.json({ channel: getChannel(id(req, "cid")) });
});

r.patch("/api/channels/:cid", (req, res) => {
  const patch = parse(z.object({ name: z.string().optional(), purpose: z.string().max(1000).optional(), kind: z.enum(["public", "private"]).optional() }), req.body);
  res.json({ channel: updateChannel(id(req, "cid"), patch) });
});

r.post("/api/channels/:cid/archive", (req, res) => {
  res.json({ channel: archiveChannel(id(req, "cid")) });
});

r.post("/api/channels/:cid/members", (req, res) => {
  const { agentId } = parse(z.object({ agentId: crewId }), req.body);
  res.json({ channel: addMember(id(req, "cid"), agentId) });
});

r.delete("/api/channels/:cid/members/:agentId", (req, res) => {
  res.json({ channel: removeMember(id(req, "cid"), id(req, "agentId")) });
});


r.get("/api/channels/:cid/messages", (req, res) => {
  const channel = getChannel(id(req, "cid"));
  const query = parse(z.object({ limit: limit(50), before: z.string().optional() }), req.query);
  res.json({ channel, messages: listTopLevel("channel", channel.id, query) });
});

r.post("/api/channels/:cid/messages", (req, res) => {
  const input = parse(z.object({ body: z.string(), parentId: z.string().nullish(), deliveryId: z.string().optional() }), req.body);
  const result = postToChannel(id(req, "cid"), { ...input, actor: parse(actor, req.body) });
  res.status(201).json(result);
});

r.get("/api/workspaces/:wid/messages/search", (req, res) => {
  const ws = workspaceOf(req);
  const query = parse(z.object({ q: z.string().trim().min(1), limit: limit(50) }), req.query);
  res.json({ messages: searchMessages(ws.id, query.q, query.limit) });
});

r.get("/api/messages/:mid", (req, res) => {
  res.json({ message: getMessage(id(req, "mid")) });
});

r.get("/api/messages/:mid/thread", (req, res) => {
  res.json(thread(id(req, "mid")));
});

r.get("/api/messages/:mid/deliveries", (req, res) => {
  res.json({ deliveries: deliveriesFor(getMessage(id(req, "mid")).id) });
});

r.post("/api/messages/:mid/react", (req, res) => {
  res.json({ message: addReaction(id(req, "mid"), parse(actor, req.body), parse(reaction, req.body)) });
});

r.post("/api/messages/:mid/unreact", (req, res) => {
  res.json({ message: removeReaction(id(req, "mid"), parse(actor, req.body), parse(reaction, req.body)) });
});

r.post("/api/messages/:mid/respond", (req, res) => {
  res.json(respond(id(req, "mid"), parse(respondBody, req.body)));
});


r.get("/api/workspaces/:wid/issues", (req, res) => {
  const ws = workspaceOf(req);
  const filter = parse(z.object({ status: issueStatus.optional(), assigneeId: z.string().optional(), projectId: z.string().optional(), q: z.string().optional() }), req.query);
  res.json({ issues: listIssues(ws.id, filter) });
});

r.post("/api/workspaces/:wid/issues", (req, res) => {
  const ws = workspaceOf(req);
  const input = parse(z.object(issueFields).partial().required({ title: true }), req.body);
  res.status(201).json({ issue: createIssue(ws.id, input) });
});

r.get("/api/issues/:iid", (req, res) => {
  const issue = getIssue(id(req, "iid"));
  res.json({ issue, comments: issueComments(issue.id) });
});

r.patch("/api/issues/:iid", (req, res) => {
  res.json({ issue: updateIssue(id(req, "iid"), parse(z.object(issueFields).partial(), req.body)) });
});

r.post("/api/issues/:iid/comments", (req, res) => {
  const input = parse(z.object({ body: z.string(), parentId: z.string().nullish() }), req.body);
  res.status(201).json({ comment: commentOnIssue(id(req, "iid"), { ...input, actor: parse(actor, req.body) }) });
});

r.get("/api/workspaces/:wid/issue-projects", (req, res) => {
  res.json({ projects: listProjects(workspaceOf(req).id) });
});

r.post("/api/workspaces/:wid/issue-projects", (req, res) => {
  const ws = workspaceOf(req);
  const input = parse(z.object({ key: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9]{0,9}$/), name: z.string().trim().min(1).max(200) }), req.body);
  res.status(201).json({ project: createProject(ws.id, input) });
});

// Agent triggers: the bridge's trigger runner reads the feed and asks for wakes;
// checks reach unanswered through ctx.unanswered.
r.get("/api/triggers/feed", (req, res) => {
  const { after } = parse(z.object({ after: z.coerce.number().int().min(0).optional() }), req.query);
  res.json(triggerFeed(after ?? null));
});

r.get("/api/triggers/unanswered", (req, res) => {
  const q = parse(z.object({ workspaceId: z.string().min(1), minutes: z.coerce.number().min(0).max(24 * 60).default(15) }), req.query);
  res.json({ events: unanswered(q.workspaceId, q.minutes) });
});

r.post("/api/triggers/wake", (req, res) => {
  const body = z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    trigger: z.string().regex(TRIGGER_NAME),
    surface: z.string().min(1),
    subjectId: z.string().min(1),
    messageId: z.string().min(1).optional(),
    reason: z.string().trim().min(1).max(600),
    replyIn: z.enum(["thread", "channel"]).optional(),
    key: z.string().max(200).optional(),
  });
  res.json(wake(parse(body, req.body)));
});

const onError: ErrorRequestHandler = (err, _req, res, _next) => {
  const status = err instanceof ApiError ? err.status : 500;
  if (status === 500) console.error("[kestrel-api]", err);
  res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
};
r.use(onError);
