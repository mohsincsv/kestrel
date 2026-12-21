import { crewNames, leadSystemPrompt, type Roster, readRoster, type RosterEntry, specialistPersona } from "../engine/crew.js";
import type { SessionRecord } from "./kinds.js";
import { ownerFallback } from "../owner.js";
import type { DeliveryPayload } from "../../shared/types.js";
import { agentPersona } from "../engine/crew.js";
import { currentDelivery } from "./delivery-ledger.js";
import { messageLines, ownerName } from "./extensions/comms.js";
import { TOOL_GROUPS } from "./extensions/index.js";
import { agentPrompt, trajectoryAccess } from "../swarm/agent-session.js";

export function chatPrompt(record: SessionRecord): string {
  return leadSystemPrompt({
    workspacePath: record.cwd,
    ownerFallback: ownerFallback(),
    crewHowTo:
      "Hand a specialist work with `agents` (`dispatch`). Use `execution: \"wait\"` when you need the answer before you go on, and `\"background\"` when you can keep working; a background result arrives later as an agent-update message. `strategy: \"chain\"` runs the jobs in order and hands each one the previous job's output. For longer work that should run on its own and report back, start a background task with `tasks` (`create_task`). " +
      `To check on something later on your own, write a trigger: \`.kestrel/agents/${readRoster().lead.id}/triggers/<name>/TRIGGER.md\` with frontmatter \`every: 1h\` (or \`on: [message]\`) and \`description\`, plus \`check.js\` exporting \`async function check(event, ctx)\` that returns \`null\`, or \`{ wake: true, reason, surface: "channel", subject_id: "<channel name>" }\` to wake you in that channel.`,
    toolsNote:
      "Your tools act directly on the files in this workspace. Kestrel's own tools (`agents`, `tasks`, `memory`, `board`, `workspace_init`, `goal`, `update_plan`, `ask_user`, `notify`, `set_session_name`, `model_tier`, `documents`, `swarm`) are built in. With `swarm` you list the owner's programs, read a frontier, and start or stop a run when they ask; a run spends their money, so never start one on your own. With `documents` you read and write the owner's documents, the Markdown pages they open and edit in Kestrel's document canvas. When they ask you to draft, write up or keep notes on something they'll read, put it in a document instead of a long chat reply, then tell them its title in one line. If the document is open on their screen, your edit shows up there within a second.",
    liveContext: true,
  });
}

// Channel sessions. The system prompt is the agent's persona plus what the
// session is for; each delivery's turn starts with the message that woke the agent.

function deliveryOf(record: SessionRecord): DeliveryPayload {
  const payload = currentDelivery(record.id);
  if (!payload) throw new Error(`No delivery is recorded for ${record.id}`);
  return payload;
}

function channelLine(payload: DeliveryPayload): string {
  const { channel } = payload;
  return `#${channel.name} is a channel in Kestrel where the crew and ${ownerName()} talk outside chats.${channel.purpose ? ` What it's for: ${channel.purpose}` : ""}`;
}

export function listenPrompt(record: SessionRecord): string {
  const payload = deliveryOf(record);
  const name = payload.channel.name;
  const owner = ownerName();
  const earlier = payload.recentMessages.filter((m) => m.id !== payload.message.id);
  return [
    agentPersona(record.agentId, ownerFallback()),
    `## Right now: listening in #${name}

You're not in a chat with ${owner} right now. ${channelLine(payload)} You're a member, and a new message just landed. It comes next.

Your only job this turn is to decide whether that message needs anything from you, and say so with \`respond\`. Most messages need nothing from you. A good teammate stays quiet unless they were asked, know something the others don't, or the work is plainly theirs. Quiet isn't rude here. Noise is.

Call \`respond\` once, then stop:

- \`silent\`: you have nothing to add. This is the right call most of the time.
- \`react\` with a \`feeling\`: you saw it and want to acknowledge it without words, like thanks, good news or a quick yes.
- \`reply\` with a \`body\` of at most 600 characters: a short answer in the thread, when you have something specific and useful to say right now.
- \`join\`: the message needs real work from you, more than one short reply. Kestrel then opens a conversation for you where you can read the channel, post and file issues.

Add a \`reason\` of a few words (at most 120 characters). ${owner} can see it.

Some examples:
- "Who can check these numbers?" and numbers are your area: \`join\`.
- "Shipped it, thanks all!": \`react\` with \`celebrate\`.
- A question that's clearly for someone else: \`silent\`. Replying "Sounds good!" to it is noise.`,
    `## Earlier in #${name}, oldest first\n\n${earlier.length ? messageLines(earlier) : "Nothing yet. This is the first message."}`,
  ].join("\n\n");
}

export function conversationPrompt(record: SessionRecord): string {
  const payload = deliveryOf(record);
  const owner = ownerName();
  const tasks =
    "tasks" in TOOL_GROUPS
      ? "\n- When the work needs more than talk (running code, digging through files), start a task with `tasks` and reply once it reports back."
      : "";
  return [
    agentPersona(record.agentId, ownerFallback()),
    `## Right now: a conversation in #${payload.channel.name}

You're not in a chat with ${owner} right now. ${channelLine(payload)} You're in one of its threads because someone asked for you by name, because you picked up a message that needs real work from you, or because one of your own triggers woke you. Each turn starts with the message that woke you, after anything new in the thread.

- Talk through \`channels\`. \`reply\` answers the message that woke you, in its thread, so leave out \`message_id\`. \`react\` acknowledges it without words. Nothing you write outside \`channels\` gets posted, so an answer you don't send through it is never seen.
- Keep every post to 600 characters or fewer. Kestrel refuses longer ones. Say the one thing that matters, and if the detail really needs room, put it in an issue and mention its key.
- Use \`issues\` for work that should outlive this thread: file it, update it, or comment on it.${tasks}
- When the message needs nothing from you (someone else has it, or it's just a thank-you), post nothing and end your turn with exactly \`NO_REPLY\`.

Good: "@you can you check the loader?" gets a reply saying what you found, or what you're checking first.
Bad: a reply that only says "Great question!" or repeats what was asked.`,
  ].join("\n\n");
}

/** A listen turn starts with the message itself; the channel's earlier messages are in the system prompt. */
export function listenTurn(payload: DeliveryPayload): string {
  return `${payload.message.parentId ? "A reply in a thread" : "A new message"} in #${payload.channel.name}:\n\n${messageLines([payload.message])}`;
}

/** The messages before the waking one that the agent hasn't seen in this session yet, or "" when there are none. */
function unseenLines(payload: DeliveryPayload, previous: DeliveryPayload | null): string {
  const earlier = payload.recentMessages.filter((m) => m.id !== payload.message.id);
  const lastSeen = previous ? earlier.findIndex((m) => m.id === previous.message.id) : -1;
  const unseen = earlier.slice(lastSeen + 1);
  const heading = previous ? `New in #${payload.channel.name} since your last turn` : `Recent messages in #${payload.channel.name}`;
  return unseen.length ? `${heading}, oldest first:\n\n${messageLines(unseen)}` : "";
}

/** A conversation turn starts with what the agent hasn't seen in the thread yet, then the message that woke it. */
export function conversationTurn(payload: DeliveryPayload, previous: DeliveryPayload | null): string {
  return [unseenLines(payload, previous), `This is the message that woke you:\n\n${messageLines([payload.message])}`].filter(Boolean).join("\n\n");
}

/** A trigger turn: which of the agent's own triggers fired and why, the thread, and where to answer. */
export function triggerTurn(payload: DeliveryPayload, previous: DeliveryPayload | null): string {
  const wake = payload.delivery.trigger;
  if (!wake) throw new Error(`Delivery ${payload.delivery.id} is not a trigger delivery`);
  const channel = payload.channel.name;
  const where =
    wake.replyIn === "channel"
      ? `If you have something to say, post it at the top of #${channel} with \`channels\` \`post\`, not in this thread.`
      : "If you have something to say, answer in its thread with `channels` `reply` and leave out `message_id`.";
  return [
    `Nobody tagged you. Your own trigger "${wake.name}" woke you. Why it fired: ${wake.reason}`,
    unseenLines(payload, previous),
    `The message your trigger points at:\n\n${messageLines([payload.message])}`,
    `${where} If it turns out nothing needs doing, post nothing and end your turn with exactly \`NO_REPLY\`.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function crewList(roster: Roster, lead: string, self: string): string {
  return [
    `- **${lead}** (\`${roster.lead.id}\`), the lead${self === roster.lead.id ? " (you)" : ""}.`,
    ...roster.specialists.map((s) => `- **${s.name}** (\`${s.id}\`, ${s.role ?? "specialist"})${s.id === self ? " (you)" : ""}: ${s.description}`),
  ].join("\n");
}

function workspaceBlock(cwd: string, owner: string): string {
  return `## This workspace\n\nPath: \`${cwd}\`. Your tools act directly on the files here. You're running inside Kestrel, a local app on ${owner}'s Mac.`;
}

/** A specialist session: persona, who it is on the crew, the roster. Each brief arrives as a user message, so a persistent session takes one brief per turn. */
export function specialistPrompt(record: SessionRecord): string {
  const roster = readRoster();
  const entry = roster.specialists.find((s) => s.id === record.agentId);
  if (!entry) throw new Error(`No specialist "${record.agentId}" on the roster`);
  const names = crewNames(ownerFallback());
  const { owner, lead } = names;
  const memory =
    entry.sessionMode === "persistent"
      ? "This session stays with you for the whole chat. Earlier briefs and your answers to them are above, so build on them instead of starting over."
      : "This session is only for this brief. Nothing in it carries over to the next one.";
  return [
    specialistPersona(entry, names),
    `## Who you are here\n\nYou're ${entry.name}, the ${(entry.role ?? "specialist").toLowerCase()} on ${lead}'s crew. ${lead} runs ${owner}'s work in this folder and hands you briefs. Each brief arrives as a message from ${lead}. ${owner} can also write to you from your run tab, and those messages start with "From ${owner}:". ${lead} doesn't see your tool steps, only your last message.\n\nWork the brief with your tools, then answer. Your last message is your report, and it goes back to ${lead} word for word, so make it stand on its own. You can't hand work to anyone else on the crew. If part of the brief belongs to someone else, say so in your report.\n\n${memory}`,
    `## The crew\n\n${crewList(roster, lead, entry.id)}`,
    workspaceBlock(record.cwd, owner),
  ].join("\n\n");
}

function agentLabel(entry: RosterEntry | undefined, lead: string): string {
  return entry ? `${entry.name}, the ${(entry.role ?? "specialist").toLowerCase()} on ${lead}'s crew` : `${lead}, the crew's lead`;
}

/** A task session: who is doing it, how to work unattended, and "report back when done". The brief arrives as the user message. */
export function taskPrompt(record: SessionRecord): string {
  const roster = readRoster();
  const { owner, lead } = crewNames(ownerFallback());
  const who = agentLabel(roster.specialists.find((s) => s.id === record.agentId), lead);
  return [
    `You're ${who}, running a background task. The session that started this task went back to other work, and nobody watches this one live, so nobody can answer questions here.`,
    "## How you work\n\n- Work the task through on your own with your tools. When something is unclear, make the sensible call and note what you assumed.\n- Check your work before you call it done: run it, test it, or re-read what you wrote.\n- For work with several steps, keep a short checklist with `update_plan`.\n- Stay inside the task. If you spot something else worth doing, put it in your report instead of doing it.",
    "## Report back when done\n\nWhen the task is done, or you're truly stuck, stop and write your report as your last message. The session that started the task gets a note that it ended and reads that message. Lead with the result in a sentence or two, then what you changed (with paths), how you checked it, and anything left open. If you got stuck, say exactly where and why.",
    workspaceBlock(record.cwd, owner),
  ].join("\n\n");
}

/** A trajectory session's prompt is its handoff, rendered once. It is read from the trajectory's access, so no other state can reach it. */
export function trajectoryPrompt(record: SessionRecord): string {
  const access = trajectoryAccess(record.id);
  if (!access) throw new Error(`No trajectory is attached to ${record.id}`);
  return agentPrompt(access.handoff, access.meter.maxTurns);
}
