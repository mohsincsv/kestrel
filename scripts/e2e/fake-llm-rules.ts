// The fake model's script. The first rule whose `match` returns truthy decides the reply.
// Later units add rules here; keep markers unique (`#name`) so rules never shadow each other.

export interface OpenAiMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content?: string | Array<{ type: string; text?: string }> | null;
  tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

/** Message content as plain text; pi sends both strings and arrays of text parts. */
export function textOf(content: OpenAiMessage["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => p.text ?? "").join("");
  return "";
}

export interface FakeRequest {
  messages: OpenAiMessage[];
  toolNames: string[];
  system: string;
  lastRole: OpenAiMessage["role"] | undefined;
  /** Text of the newest user message (the marker carrier). */
  lastUserText: string;
  /** Text of the newest message when it is a tool result. */
  lastToolResult: string | null;
  userTexts: string[];
  /** Kestrel's hidden workspace context messages, oldest first (left out of userTexts and lastUserText). */
  contextTexts: string[];
}

export interface FakeReply {
  text?: string;
  toolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>;
  /** Characters per streamed text chunk. */
  chunkSize?: number;
  /** Pause between streamed chunks, so tests can steer or abort mid-reply. */
  chunkDelayMs?: number;
  /** Fail the request with this HTTP status and error message instead of answering. */
  error?: { status: number; message: string };
  /** Overrides the finish reason, for example `length` for a reply the context window cut off. */
  finishReason?: "length";
}

export interface Rule {
  name: string;
  match: (req: FakeRequest) => RegExpMatchArray | boolean | null;
  reply: (req: FakeRequest, match: RegExpMatchArray | null) => FakeReply;
}

export const RULES: Rule[] = [
  ...U32_RULES(),
  ...U22_RULES(),
  ...U24_RULES(),
  ...U4B_AFTER_TOOL_RULES(),
  ...U5B_RULES(),
  {
    name: "after-tool",
    match: (r) => r.lastRole === "tool",
    reply: (r) => ({ text: `Tool said: ${(r.lastToolResult ?? "").trim().split("\n")[0].slice(0, 120)}` }),
  },
  { name: "no-room", match: (r) => /#no-room\b/.test(r.lastUserText), reply: () => ({ text: "", finishReason: "length" }) },
  {
    name: "ack",
    match: (r) => r.lastUserText.match(/#ack\b/),
    reply: (r) => ({ text: `ack: ${r.lastUserText}` }),
  },
  {
    name: "slowread",
    match: (r) => r.lastUserText.match(/#slowread\s+(\S+)/),
    reply: (_r, m) => ({ text: "reading slowly ".repeat(6).trim(), chunkSize: 5, chunkDelayMs: 100, toolCalls: [{ name: "read", arguments: { path: m![1] } }] }),
  },
  {
    name: "read",
    match: (r) => r.lastUserText.match(/#read\s+(\S+)/),
    reply: (_r, m) => ({ text: "Let me read it.", toolCalls: [{ name: "read", arguments: { path: m![1] } }] }),
  },
  {
    name: "slow",
    match: (r) => r.lastUserText.match(/#slow\b/),
    reply: () => ({ text: "slow ".repeat(40).trim(), chunkSize: 5, chunkDelayMs: 100 }),
  },
  {
    name: "echo",
    match: (r) => r.lastUserText.match(/#echo\s+(.+)/),
    reply: (_r, m) => ({ text: `echo: ${m![1]}`, chunkSize: 4, chunkDelayMs: 10 }),
  },
  {
    name: "recall",
    match: (r) => r.lastUserText.match(/#recall\b/),
    reply: (r) => ({ text: `You said: ${r.userTexts.slice(0, -1).join(" | ")}` }),
  },
  ...U2_RULES(),
  ...U4B_RULES(),
  ...U3_RULES(),
  ...U6B_RULES(),
  ...U9_RULES(),
  ...U14_RULES(),
  ...U17_RULES(),
  ...U23_RULES(),
  {
    name: "default",
    match: () => true,
    reply: () => ({ text: "ok" }),
  },
];

/** U2 (extensions): one rule per Kestrel tool, plus the model failure recovery retries and goal continuations. */
function U2_RULES(): Rule[] {
  const tool = (name: string, args: Record<string, unknown>, text = ""): FakeReply => ({ text, toolCalls: [{ name, arguments: args }] });
  const marker = (re: RegExp) => (r: FakeRequest) => r.lastUserText.match(re);
  const CONTINUE = "Continue working toward the goal";
  return [
    // A 400 with no retryable wording, so pi's own auto-retry stays out of the way and Kestrel's recovery runs.
    { name: "u2-fail-once", match: marker(/#fail-once\b/), reply: () => ({ error: { status: 400, message: "fake model refused this request" } }) },
    { name: "u2-recover", match: (r) => r.lastUserText.startsWith("Your last turn was interrupted by a model error"), reply: () => ({ text: "Recovered after the error." }) },
    { name: "u2-agent-update", match: marker(/#u2-update/), reply: (r) => ({ text: `Noted: ${r.lastUserText.slice(0, 80)}` }) },
    { name: "u2-title", match: marker(/#title\s+(.+)/), reply: (_r, m) => tool("set_session_name", { title: m![1].trim() }) },
    {
      name: "u2-plan",
      match: marker(/#plan\b/),
      reply: () =>
        tool("update_plan", {
          plan: [
            { step: "Read the data", status: "completed" },
            { step: "Fit the model", status: "in_progress" },
            { step: "Write it up", status: "pending" },
          ],
          explanation: "First pass",
        }),
    },
    { name: "u2-tier", match: marker(/#tier(?:\s+(\w+))?/), reply: (_r, m) => tool("model_tier", m![1] ? { tier: m![1] } : {}) },
    { name: "u2-goal-create", match: marker(/#goal-create\b/), reply: () => tool("goal", { op: "create", objective: "Tidy the notes #gcont" }) },
    { name: "u2-goal-complete", match: marker(/#goal-complete\b/), reply: () => tool("goal", { op: "complete" }) },
    {
      // The first continuation does real work; every later one does nothing, which is stagnation.
      name: "u2-goal-continue",
      match: (r) => r.lastUserText.startsWith(CONTINUE),
      reply: (r) => (r.userTexts.filter((t) => t.startsWith(CONTINUE)).length === 1 ? tool("ls", { path: "." }) : { text: "Nothing new to do yet." }),
    },
    {
      name: "u2-ask",
      match: marker(/#ask\b/),
      reply: () =>
        tool("ask_user", {
          questions: [
            { question: "Which dataset?", type: "single", options: ["2024", "2025"] },
            { question: "Which charts?", type: "multi", options: ["bar", "line", "pie"] },
            { question: "Anything else?", type: "text" },
          ],
        }),
    },
    { name: "u2-init", match: marker(/#init\s+(\w+)/), reply: (_r, m) => tool("workspace_init", { template: m![1] }) },
    { name: "u2-remember", match: marker(/#remember\s+(.+)/), reply: (_r, m) => tool("memory", { action: "write", tier: "profile", fact: m![1].trim() }) },
    { name: "u2-board", match: marker(/#board\s+(.+)/), reply: (_r, m) => tool("board", { action: "update", section: "Working on", items: [m![1].trim()], mode: "replace" }) },
    { name: "u2-alert", match: marker(/#alert\b/), reply: () => tool("notify", { title: "Run finished", body: "All checks done" }) },
  ];
}

/** U4b (channel sessions): what each crew member does with a channel message, by session kind and persona. */
function U4B_RULES(): Rule[] {
  const tool = (name: string, args: Record<string, unknown>): FakeReply => ({ toolCalls: [{ name, arguments: args }] });
  const listening = (r: FakeRequest) => r.toolNames.includes("respond");
  const conversing = (r: FakeRequest) => r.toolNames.includes("channels") && !r.toolNames.includes("read");
  /** A conversation turn lists what's new in the thread, then the message that woke the agent; rules read only the latter. */
  const woke = (r: FakeRequest) => r.lastUserText.split("This is the message that woke you:").at(-1) ?? "";
  const persona = (r: FakeRequest) => r.system.match(/You are (\w+)/)?.[1] ?? "";
  const TRIAGE: Record<string, FakeReply> = {
    Critic: tool("respond", { decision: "react", feeling: "agree", reason: "Agreed" }),
    Planner: tool("respond", { decision: "reply", body: "Plan: split ingest from scoring, then test each half.", reason: "I have a plan" }),
    Engineer: tool("respond", { decision: "join", reason: "I can build it" }),
    Analyst: tool("respond", { decision: "silent", reason: "Not my area" }),
    Kestrel: tool("respond", { decision: "silent", reason: "The crew has it" }),
  };
  return [
    { name: "u4b-call", match: (r) => r.lastUserText.match(/#u4b-call (\w+) (\{.*\})\s*$/s), reply: (_r, m) => tool(m![1], JSON.parse(m![2])) },
    { name: "u4b-triage", match: (r) => listening(r) && /#u4b-triage\b/.test(r.lastUserText), reply: (r) => TRIAGE[persona(r)] ?? { text: "Nothing from me." } },
    { name: "u4b-join", match: (r) => conversing(r) && /#u4b-triage\b/.test(woke(r)), reply: () => tool("channels", { action: "reply", body: "Joined: I can build the split today." }) },
    { name: "u4b-plain", match: (r) => conversing(r) && /#u4b-plain\b/.test(woke(r)), reply: () => ({ text: "Plain answer: the loader is fine." }) },
    { name: "u4b-noreply", match: (r) => conversing(r) && /#u4b-noreply\b/.test(woke(r)), reply: () => ({ text: "NO_REPLY" }) },
    {
      name: "u4b-followup",
      match: (r) => conversing(r) && /#u4b-followup\b/.test(woke(r)),
      reply: (r) => tool("channels", { action: "reply", body: `Turn ${r.userTexts.length}: I start tomorrow.` }),
    },
    {
      name: "u4b-relay",
      match: (r) => (conversing(r) ? woke(r).match(/#u4b-relay((?: [a-z]+)*)/) : null),
      reply: (_r, m) => {
        const [next, ...rest] = m![1].trim().split(" ").filter(Boolean);
        return tool("channels", { action: "reply", body: next ? `@${next} #u4b-relay ${rest.join(" ")}`.trim() : "End of the relay." });
      },
    },
    { name: "u4b-long", match: (r) => listening(r) && /#u4b-long\b/.test(r.lastUserText), reply: () => tool("respond", { decision: "reply", body: "x".repeat(700) }) },
    { name: "u4b-long-post", match: (r) => !listening(r) && r.lastUserText.match(/#u4b-long-post (\S+)/), reply: (_r, m) => tool("channels", { action: "post", channel: m![1], body: "y".repeat(700) }) },
    { name: "u4b-twice", match: (r) => listening(r) && /#u4b-twice\b/.test(r.lastUserText), reply: () => tool("respond", { decision: "silent", reason: "First answer" }) },
    { name: "u4b-slow", match: (r) => listening(r) && /#u4b-slow\b/.test(r.lastUserText), reply: () => ({ text: "thinking ".repeat(30).trim(), chunkSize: 6, chunkDelayMs: 60 }) },
  ];
}

/** U4b rules that answer a tool result, so they run before the generic after-tool reply. */
function U4B_AFTER_TOOL_RULES(): Rule[] {
  const tool = (name: string, args: Record<string, unknown>): FakeReply => ({ toolCalls: [{ name, arguments: args }] });
  const afterTool = (r: FakeRequest) => r.lastRole === "tool";
  return [
    {
      name: "u4b-retry-short",
      match: (r) => afterTool(r) && /600 characters/.test(r.lastToolResult ?? "") && /#u4b-long/.test(r.lastUserText),
      reply: (r) =>
        r.toolNames.includes("respond")
          ? tool("respond", { decision: "reply", body: "Short version: it works." })
          : tool("channels", { action: "post", channel: r.lastUserText.match(/#u4b-long-post (\S+)/)?.[1] ?? "general", body: "Short version: the loader is fixed." }),
    },
    {
      name: "u4b-twice-again",
      match: (r) => afterTool(r) && /#u4b-twice\b/.test(r.lastUserText) && /stayed silent/.test(r.lastToolResult ?? ""),
      reply: () => tool("respond", { decision: "react", feeling: "love" }),
    },
  ];
}

/** U3 (crew): the lead's agents and tasks calls, the specialist and task sessions' replies, and the lead answering an update. */
function U3_RULES(): Rule[] {
  const calls = (...list: Array<[string, Record<string, unknown>]>): FakeReply => ({ toolCalls: list.map(([name, args]) => ({ name, arguments: args })) });
  const agents = (args: Record<string, unknown>) => calls(["agents", args]);
  const tasks = (args: Record<string, unknown>) => calls(["tasks", args]);
  const marker = (re: RegExp) => (r: FakeRequest) => r.lastUserText.match(re);
  const HOLD = "#u3-hold";
  const hold4 = ["engineer", "analyst", "scout", "planner"].map((agent) => ({ agent, task: HOLD }));
  return [
    // Specialist and task sessions: answer with the given word, slowly, or hold the reply open until stopped.
    { name: "u3-say", match: marker(/#u3-say (\S+)/), reply: (_r, m) => ({ text: m![1] }) },
    { name: "u3-say-slow", match: marker(/#u3-say-slow (\S+)/), reply: (_r, m) => ({ text: m![1], chunkSize: 1, chunkDelayMs: 60 }) },
    { name: "u3-hold", match: marker(/#u3-hold\b/), reply: () => ({ text: "held ".repeat(100), chunkSize: 5, chunkDelayMs: 200 }) },
    // The lead answering an update that the steer backbone delivered.
    { name: "u3-update", match: marker(/^(agent|task)-update /m), reply: (r) => ({ text: `Lead saw: ${r.lastUserText.split("\n")[0].slice(0, 160)}` }) },
    // The lead's agents calls.
    { name: "u3-roster", match: marker(/#u3-roster\b/), reply: () => agents({ action: "roster" }) },
    { name: "u3-park", match: marker(/#u3-park\b/), reply: () => agents({ action: "park", agent: "critic" }) },
    { name: "u3-wait", match: marker(/#u3-wait\b/), reply: () => agents({ action: "dispatch", execution: "wait", delivery: "full", jobs: [{ agent: "critic", task: "#u3-say CRITIC-SAYS-42 Review the pilot plan." }] }) },
    { name: "u3-bg", match: marker(/#u3-bg\b/), reply: () => agents({ action: "dispatch", execution: "background", jobs: [{ agent: "scout", task: "#u3-say-slow SCOUT-FOUND-7 Find the model card." }] }) },
    {
      name: "u3-parallel",
      match: marker(/#u3-parallel\b/),
      reply: () => agents({ action: "dispatch", jobs: [{ agent: "engineer", task: "#u3-say-slow ENG-1" }, { agent: "analyst", task: "#u3-say ANA-2" }] }),
    },
    {
      name: "u3-chain",
      match: marker(/#u3-chain(?![\w-])/),
      reply: () => agents({ action: "dispatch", strategy: "chain", jobs: [{ agent: "critic", task: "#u3-say CHAIN-A" }, { agent: "planner", task: "#u3-say CHAIN-B", model_tier: "economy" }] }),
    },
    {
      name: "u3-chain-hold",
      match: marker(/#u3-chain-hold\b/),
      reply: () => agents({ action: "dispatch", strategy: "chain", execution: "background", jobs: [{ agent: "engineer", task: HOLD }, { agent: "analyst", task: "#u3-say NEVER-SENT" }] }),
    },
    { name: "u3-recover", match: marker(/#u3-recover\b/), reply: () => agents({ action: "dispatch", jobs: [{ agent: "engineer", task: "#fail-once then recover" }] }) },
    {
      name: "u3-breadth",
      match: marker(/#u3-breadth\b/),
      reply: () => agents({ action: "dispatch", jobs: ["critic", "planner", "engineer", "analyst", "scout"].map((agent) => ({ agent, task: "#u3-say X" })) }),
    },
    { name: "u3-hold4", match: marker(/#u3-hold4\b/), reply: () => agents({ action: "dispatch", execution: "background", jobs: hold4 }) },
    { name: "u3-one-more", match: marker(/#u3-one-more\b/), reply: () => agents({ action: "dispatch", execution: "background", jobs: [{ agent: "critic", task: HOLD }] }) },
    { name: "u3-stop-agents", match: marker(/#u3-stop-agents ([\w,]+)/), reply: (_r, m) => calls(...m![1].split(",").map((agent): [string, Record<string, unknown>] => ["agents", { action: "stop", agent }])) },
    { name: "u3-stop", match: marker(/#u3-stop (run-[0-9a-f]{8})/), reply: (_r, m) => agents({ action: "stop", run_id: m![1] }) },
    { name: "u3-result", match: marker(/#u3-result (run-[0-9a-f]{8})/), reply: (_r, m) => agents({ action: "result", run_id: m![1] }) },
    { name: "u3-runs", match: marker(/#u3-runs\b/), reply: () => agents({ action: "runs" }) },
    { name: "u3-message", match: marker(/#u3-message (run-[0-9a-f]{8})/), reply: (_r, m) => agents({ action: "message", run_id: m![1], message: "Also check the appendix." }) },
    // The lead's tasks calls.
    {
      name: "u3-task",
      match: marker(/#u3-task(?![\w-])/),
      reply: () =>
        tasks({ action: "create_task", task_id: "tidy-notes", agent: "engineer", task: "#u3-say-slow TASK-DONE-9 Sort notes.txt.", context: "notes.txt has two lines.", completion: "the notes are sorted" }),
    },
    { name: "u3-task-status", match: marker(/#u3-task-status (\S+)/), reply: (_r, m) => tasks({ action: "task_status", task_id: m![1] }) },
    { name: "u3-task-hold", match: marker(/#u3-task-hold (\d+)-(\d+)/), reply: (_r, m) => calls(...Array.from({ length: Number(m![2]) - Number(m![1]) + 1 }, (_, i): [string, Record<string, unknown>] => ["tasks", { action: "create_task", task_id: `hold-${Number(m![1]) + i}`, task: HOLD }])) },
    { name: "u3-task-stop", match: marker(/#u3-task-stop (\d+)-(\d+)/), reply: (_r, m) => calls(...Array.from({ length: Number(m![2]) - Number(m![1]) + 1 }, (_, i): [string, Record<string, unknown>] => ["tasks", { action: "stop_task", task_id: `hold-${Number(m![1]) + i}` }])) },
    { name: "u3-task-steer", match: marker(/#u3-task-steer (\S+)/), reply: (_r, m) => tasks({ action: "steer_task", task_id: m![1], message: "Use the second file too." }) },
    { name: "u3-task-follow", match: marker(/#u3-task-follow (\S+)/), reply: (_r, m) => tasks({ action: "follow_up_task", task_id: m![1], message: "Then tidy the README." }) },
    { name: "u3-worktree", match: marker(/#u3-worktree\b/), reply: () => tasks({ action: "create_task", task_id: "wt", task: "#u3-say WT", isolation: "worktree" }) },
    { name: "u3-task-resume", match: marker(/#u3-task-resume\b/), reply: () => tasks({ action: "resume_task", task_id: "tidy-notes" }) },
  ];
}

/** U5b (python): run the owner's code as a cell, then answer with the whole cell result instead of its first line. */
function U5B_RULES(): Rule[] {
  const lastCallName = (r: FakeRequest): string | undefined => {
    const toolMsg = r.messages[r.messages.length - 1];
    const calls = r.messages.flatMap((m) => m.tool_calls ?? []);
    return calls.find((c) => c.id === toolMsg?.tool_call_id)?.function.name;
  };
  return [
    { name: "u5b-after-python", match: (r) => r.lastRole === "tool" && lastCallName(r) === "python", reply: (r) => ({ text: `Python said: ${r.lastToolResult ?? ""}` }) },
    {
      // `#py <code>` runs <code> with a 30 s timeout; `#py timeout=<seconds> <code>` sets another.
      name: "u5b-py",
      match: (r) => r.lastUserText.match(/#py(?:\s+timeout=(\S+))?\s+([\s\S]+)/),
      reply: (_r, m) => ({ toolCalls: [{ name: "python", arguments: { code: m![2], timeout: m![1] ? Number(m![1]) : 30 } }] }),
    },
  ];
}

/** U6b (crew UI): specialist and task replies that last a few seconds, so the UI can be watched mid-run, and the lead's calls that start them. */
function U6B_RULES(): Rule[] {
  const marker = (re: RegExp) => (r: FakeRequest) => r.lastUserText.match(re);
  const tool = (name: string, args: Record<string, unknown>): FakeReply => ({ toolCalls: [{ name, arguments: args }] });
  return [
    // A brief holding "#u6b-slow <seconds> <WORD>" streams for about that many seconds, then ends with WORD.
    { name: "u6b-slow", match: marker(/#u6b-slow (\d+) (\S+)/), reply: (_r, m) => ({ text: `${"Checking. ".repeat(Number(m![1]) * 2)}${m![2]}`, chunkSize: 10, chunkDelayMs: 500 }) },
    // A reply of about 11 KB, so a full-delivery wait result is over the output store's 8 KB and gets cut to a preview.
    { name: "u6b-long", match: marker(/#u6b-long (\S+)/), reply: (_r, m) => ({ text: `${m![1]} ${"long report line. ".repeat(600)}`, chunkSize: 2000 }) },
    {
      name: "u6b-wait-long",
      match: marker(/#u6b-wait-long\b/),
      reply: () => tool("agents", { action: "dispatch", execution: "wait", delivery: "full", jobs: [{ agent: "engineer", task: "#u6b-long LONG-REPORT-1 Write the long report." }] }),
    },
    {
      name: "u6b-wait",
      match: marker(/#u6b-wait\b/),
      reply: () => tool("agents", { action: "dispatch", execution: "wait", delivery: "full", jobs: [{ agent: "critic", task: "#u6b-slow 3 CRITIC-SAYS-42 Review the pilot plan." }] }),
    },
    {
      name: "u6b-bg",
      match: marker(/#u6b-bg\b/),
      reply: () =>
        tool("agents", {
          action: "dispatch",
          execution: "background",
          jobs: [
            { agent: "scout", task: "#u6b-slow 3 SCOUT-FOUND-7 Find the model card." },
            { agent: "analyst", task: "#u6b-slow 7 ANALYST-SAYS-9 Check the noise floor." },
          ],
        }),
    },
    {
      name: "u6b-task",
      match: marker(/#u6b-task\b/),
      reply: () => tool("tasks", { action: "create_task", task_id: "sort-notes", agent: "engineer", task: "#u6b-slow 4 TASK-OK-5 Sort notes.txt.", completion: "notes.txt is sorted" }),
    },
  ];
}

/** U9 (triggers): a trigger turn whose reason carries `#u9-say <word>` replies "heard <word>" in the thread it points at. */
function U9_RULES(): Rule[] {
  const conversing = (r: FakeRequest) => r.toolNames.includes("channels") && !r.toolNames.includes("read");
  return [
    {
      name: "u9-say",
      match: (r) => (conversing(r) ? r.lastUserText.match(/Your own trigger "[^"]+" woke you\. Why it fired: #u9-say (\S+)/) : null),
      reply: (_r, m) => ({ toolCalls: [{ name: "channels", arguments: { action: "reply", body: `heard ${m![1]}` } }] }),
    },
  ];
}

/** U14 (documents): `#u14-doc {json}` calls the `documents` tool with those arguments. */
function U14_RULES(): Rule[] {
  return [{ name: "u14-doc", match: (r) => r.lastUserText.match(/#u14-doc (\{.*\})\s*$/s), reply: (_r, m) => ({ toolCalls: [{ name: "documents", arguments: JSON.parse(m![1]) }] }) }];
}

/** U17 (run tabs): the lead's background jobs for the owner to message (`#u17-bg-critic <seconds>` streams that long), and `#u17-heard <word>` answered as "heard <word>". */
function U17_RULES(): Rule[] {
  const marker = (re: RegExp) => (r: FakeRequest) => r.lastUserText.match(re);
  const tool = (name: string, args: Record<string, unknown>): FakeReply => ({ toolCalls: [{ name, arguments: args }] });
  return [
    { name: "u17-heard", match: marker(/#u17-heard (\S+)/), reply: (_r, m) => ({ text: `heard ${m![1]}` }) },
    {
      name: "u17-bg-critic",
      match: marker(/#u17-bg-critic (\d+)/),
      reply: (_r, m) => tool("agents", { action: "dispatch", execution: "background", jobs: [{ agent: "critic", task: `#u6b-slow ${m![1]} CRITIC-17 Review the plan.` }] }),
    },
    { name: "u17-bg-scout", match: marker(/#u17-bg-scout\b/), reply: () => tool("agents", { action: "dispatch", execution: "background", jobs: [{ agent: "scout", task: "#u3-say SCOUT-17" }] }) },
    { name: "u17-task", match: marker(/#u17-task\b/), reply: () => tool("tasks", { action: "create_task", task_id: "steer-me", task: "#u6b-slow 4 TASK-17 Sort the notes." }) },
  ];
}

/**
 * U22 (swarm stack): the explore worker's answer, chosen by its trajectory index so every wave is the same. The program is the
 * faster-dedupe example. Index 0 is a correct fast version, 1 a fast version that gets NaN wrong, 2 changes a protected test file, 3 breaks ordering.
 */
function U22_RULES(): Rule[] {
  const file = (path: string, body: string) => `<<<<FILE ${path}\n${body}\n>>>>`;
  const fast = "export function dedupe(list) {\n  const seen = new Set();\n  const out = [];\n  for (const item of list) {\n    if (item !== item) continue;\n    if (!seen.has(item)) {\n      seen.add(item);\n      out.push(item);\n    }\n  }\n  return out;\n}";
  const byIndex: string[] = [
    file("src/dedupe.mjs", fast),
    file("src/dedupe.mjs", "export function dedupe(list) {\n  return [...new Set([...list])];\n}"),
    `${file("tests/cases.json", "[]")}\n${file("src/dedupe.mjs", fast)}`,
    file("src/dedupe.mjs", "export function dedupe(list) {\n  return [...new Set(list)].sort();\n}"),
  ];
  return [
    {
      name: "u22-swarm-explore",
      match: (r) => r.lastUserText.match(/#kestrel-swarm explore[\s\S]*Trajectory: \S+-w\d+-t(\d+)/),
      reply: (_r, m) => ({ text: byIndex[Number(m![1]) % byIndex.length] }),
    },
    { name: "u22-swarm-synthesis", match: (r) => /#kestrel-swarm synthesis/.test(r.lastUserText), reply: () => ({ text: "No combination worth making." }) },
  ];
}

let raised = 0;
/** U32 (the `kestrel` command): the numbers program, where every answer beats the one before it. */
function U32_RULES(): Rule[] {
  return [{ name: "u32-numbers", match: (r) => /#kestrel-swarm explore[\s\S]*Raise the total of a, b and c/.test(r.lastUserText), reply: () => ({ text: `<<<<FILE a.txt\n${++raised}\n>>>>` }) }];
}

/** U23 (workbench): the lead calls the swarm tool with the JSON arguments after the marker. */
function U23_RULES(): Rule[] {
  return [{ name: "u23-swarm-tool", match: (r) => r.lastUserText.match(/#swarm-tool (\{.*\})\s*$/s), reply: (_r, m) => ({ toolCalls: [{ name: "swarm", arguments: JSON.parse(m![1]) }] }) }];
}

/**
 * U24 (agent worker): scripted tool calls for a trajectory session, chosen by its trajectory index and by how many tool results
 * it has seen. Index 0 reads, runs a line of its own code, writes a correct fast version and checks it, 1 tries paths that leave
 * the root and then edits a protected file, 2 deletes a file that is not there then writes the fast version, 3 breaks ordering.
 * `#u24-slow` in the objective makes the first reply stream for seconds, so a short lease expires under it. `#u24-hold` does the
 * same so several sessions' first calls overlap.
 */
function U24_RULES(): Rule[] {
  const fast = "export function dedupe(list) {\n  const seen = new Set();\n  const out = [];\n  for (const item of list) {\n    if (item !== item) continue;\n    if (!seen.has(item)) {\n      seen.add(item);\n      out.push(item);\n    }\n  }\n  return out;\n}\n";
  const write = (path: string, content: string) => ({ name: "candidate", arguments: { action: "write", path, content } });
  const scripts: Array<Array<{ name: string; arguments: Record<string, unknown> }>> = [
    [{ name: "candidate", arguments: { action: "list" } }, { name: "candidate", arguments: { action: "read", path: "src/dedupe.mjs" } }, { name: "candidate", arguments: { action: "run", content: "import { dedupe } from './src/dedupe.mjs';\nconsole.log(JSON.stringify(dedupe([1, 1, 2])));" } }, write("src/dedupe.mjs", fast), { name: "candidate", arguments: { action: "check" } }],
    [write("../x", "x"), write("/tmp/u24-absolute.txt", "x"), write("tests/cases.json", "[]"), write("src/dedupe.mjs", fast)],
    [{ name: "candidate", arguments: { action: "delete", path: "src/missing.mjs" } }, write("src/dedupe.mjs", fast)],
    [write("src/dedupe.mjs", "export function dedupe(list) {\n  return [...new Set(list)].sort();\n}\n")],
  ];
  return [
    {
      name: "u24-agent-slow",
      match: (r) => /#u24-slow/.test(r.system) && /#kestrel-swarm agent/.test(r.system),
      reply: () => ({ text: "Still thinking about it, one word at a time. ".repeat(4), chunkSize: 4, chunkDelayMs: 150 }),
    },
    {
      name: "u24-agent-hold",
      match: (r) => /#u24-hold/.test(r.system) && /#kestrel-swarm agent/.test(r.system),
      reply: () => ({ text: "Holding on this one for a moment longer.", chunkSize: 2, chunkDelayMs: 200 }),
    },
    {
      name: "u24-agent",
      match: (r) => r.system.match(/#kestrel-swarm agent[\s\S]*Trajectory: \S+-w\d+-t(\d+)/),
      reply: (r, m) => {
        const script = scripts[Number(m![1]) % scripts.length];
        const step = r.messages.filter((x) => x.role === "tool").length;
        return step < script.length ? { toolCalls: [script[step]] } : { text: "Replaced the quadratic scan with a Set." };
      },
    },
  ];
}
