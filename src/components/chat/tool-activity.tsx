import { useId, useState } from "react";
import type { ToolCallBlock } from "../../../shared/types.js";
import { parseToolInput } from "../../lib/stream.js";
import { cn } from "../../lib/utils.js";
import { FEELINGS } from "../channels/message.js";
import { Icon } from "../ui/icon.js";
import { Markdown } from "./markdown.js";

// Collapsed "activity" rows for tool calls, .

type Kind = "explore" | "edit" | "command" | "web" | "agent" | "plan" | "comms" | "issues" | "tool";

interface ToolMeta {
  kind: Kind;
  icon: string;
  done: string;
  running: string;
  target: string | null;
  /** What went wrong, in words, when the result says (a python cell's status line). Replaces the "Tried …" verb. */
  failure?: string | null;
}

export const ROW =
  "group/activity -mx-2 flex h-8 w-[calc(100%+1rem)] min-w-0 items-center gap-2 rounded-keycap px-2 text-left text-body text-foreground/50 outline-none transition-colors duration-150 ease-out-soft enabled:hover:bg-foreground/[0.04] enabled:hover:text-foreground/80 focus-visible:bg-foreground/[0.04] focus-visible:text-foreground/80";

function basename(p: unknown): string | null {
  if (typeof p !== "string" || !p) return null;
  const parts = p.split("/").filter(Boolean);
  return (parts[parts.length - 1] ?? p).slice(0, 120);
}

export function firstLine(s: unknown, max = 120): string | null {
  if (typeof s !== "string" || !s.trim()) return null;
  return s.trim().split("\n")[0].slice(0, max);
}

function quoted(s: unknown, max = 80): string | null {
  if (typeof s !== "string" || !s) return null;
  return `“${s.slice(0, max)}”`;
}

function mcpParts(name: string): { server: string; tool: string } | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? { server: m[1], tool: m[2] } : null;
}

/** Kestrel's own tools: built into pi chats under their bare names, reached as mcp__kestrel__<name> from Claude Code. */
const KESTREL_TOOLS = new Set(["ask_user", "memory", "board", "workspace_init", "goal", "notify", "update_plan", "set_session_name", "model_tier"]);

function kestrelTool(name: string): string | null {
  const mcp = mcpParts(name);
  if (mcp) return mcp.server === "kestrel" ? mcp.tool : null;
  return KESTREL_TOOLS.has(name) ? name : null;
}

/** The owner's answers from a finished ask_user result ("Answer: …" lines), or null when there are none. */
function askAnswers(t: ToolCallBlock): string[] | null {
  const lines = (t.result ?? "").split("\n").filter((l) => l.startsWith("Answer: "));
  return lines.length ? lines.map((l) => l.slice("Answer: ".length)) : null;
}

type PlanItem = { step?: string; status?: string };

export function planOf(t: ToolCallBlock): PlanItem[] {
  const plan = parseToolInput(t).plan;
  return Array.isArray(plan) ? (plan as PlanItem[]) : [];
}

export function toolMeta(t: ToolCallBlock): ToolMeta {
  const a = parseToolInput(t);
  const n = t.name.toLowerCase();
  const mcp = mcpParts(t.name);
  const kt = kestrelTool(t.name);
  if (kt) {
    switch (kt) {
      case "ask_user": {
        const answers = askAnswers(t);
        const count = Array.isArray(a.questions) ? a.questions.length : 1;
        if (answers) return { kind: "tool", icon: "message-square", done: count === 1 ? "Answered a question" : `Answered ${count} questions`, running: "Asking you a question", target: answers.join(" · ").slice(0, 120) };
        return { kind: "tool", icon: "message-square", done: "Asked you a question", running: "Asking you a question", target: null };
      }
      case "update_plan": {
        const plan = planOf(t);
        const done = plan.filter((p) => p.status === "completed").length;
        return { kind: "plan", icon: "list-todo", done: "Updated the plan", running: "Updating the plan", target: plan.length ? `${done} of ${plan.length} done` : null };
      }
      case "set_session_name":
        return { kind: "tool", icon: "pen-line", done: "Renamed the chat", running: "Renaming the chat", target: firstLine(a.title, 80) };
      case "model_tier":
        return a.tier
          ? { kind: "tool", icon: "gauge", done: "Switched model tier", running: "Switching model tier", target: firstLine(a.tier) }
          : { kind: "tool", icon: "gauge", done: "Checked the model tier", running: "Checking the model tier", target: null };
      case "memory": {
        const act = String(a.action ?? "");
        if (act === "recall") return { kind: "explore", icon: "brain", done: "Searched memory", running: "Searching memory", target: quoted(a.query) };
        if (act === "forget") return { kind: "tool", icon: "brain", done: "Forgot a fact", running: "Forgetting a fact", target: null };
        return { kind: "tool", icon: "brain", done: "Remembered", running: "Remembering", target: firstLine(a.fact, 80) };
      }
      case "board":
        return a.action === "update"
          ? { kind: "edit", icon: "list-todo", done: "Updated the board", running: "Updating the board", target: firstLine(a.section) }
          : { kind: "explore", icon: "list-todo", done: "Read the board", running: "Reading the board", target: null };
      case "workspace_init":
        return { kind: "edit", icon: "folder-open", done: "Set up workspace memory", running: "Setting up workspace memory", target: firstLine(a.template) };
      case "goal": {
        // Claude Code's tool server says set/status; pi's goal extension says create/get/resume.
        const op = String(a.op ?? "status");
        const verbs: Record<string, [string, string]> = {
          set: ["Set the goal", "Setting the goal"],
          create: ["Set the goal", "Setting the goal"],
          resume: ["Resumed the goal", "Resuming the goal"],
          complete: ["Marked the goal done", "Marking the goal done"],
          drop: ["Dropped the goal", "Dropping the goal"],
          status: ["Checked the goal", "Checking the goal"],
          get: ["Checked the goal", "Checking the goal"],
        };
        const [done, running] = verbs[op] ?? verbs.status;
        return { kind: "plan", icon: "flag", done, running, target: op === "set" || op === "create" ? firstLine(a.objective, 90) : null };
      }
      case "notify":
        return { kind: "tool", icon: "bell", done: "Sent you an alert", running: "Sending you an alert", target: firstLine(a.title) };
    }
  }
  if (mcp) {
    const label = mcp.tool.replace(/[_-]+/g, " ");
    return { kind: "tool", icon: "plug", done: `Used ${label}`, running: `Using ${label}`, target: mcp.server.replace(/^claude_ai_/, "") };
  }
  switch (n) {
    case "read":
      return { kind: "explore", icon: "file", done: "Read", running: "Reading", target: basename(a.file_path ?? a.path) };
    case "grep":
      return { kind: "explore", icon: "search", done: "Searched the code", running: "Searching the code", target: firstLine(a.pattern) };
    case "glob":
    case "ls":
      return { kind: "explore", icon: "list", done: "Listed", running: "Listing", target: firstLine(a.pattern ?? a.path) };
    case "edit":
    case "multiedit":
    case "notebookedit":
      return { kind: "edit", icon: "pencil", done: "Edited", running: "Editing", target: basename(a.file_path ?? a.notebook_path) };
    case "write":
      return { kind: "edit", icon: "file-plus", done: "Created", running: "Creating", target: basename(a.file_path) };
    case "bash":
    case "powershell":
      return { kind: "command", icon: "square-terminal", done: "Ran a command", running: "Running a command", target: firstLine(a.command) };
    case "websearch":
      return { kind: "web", icon: "globe", done: "Searched the web", running: "Searching the web", target: quoted(a.query) };
    case "webfetch":
      return { kind: "web", icon: "globe", done: "Read a page", running: "Reading a page", target: firstLine(a.url) };
    case "task":
    case "agent":
      return {
        kind: "agent",
        icon: "users",
        done: "Asked an agent",
        running: "Asking an agent",
        target: firstLine(a.description) ?? firstLine(a.subagent_type),
      };
    case "python":
    case "ipython":
      return { kind: "command", icon: "code", done: "Ran code", running: "Running code", target: null, failure: t.status === "error" ? pythonCell(t.result).failure : null };
    case "channels":
      return channelMeta(t, a);
    case "issues":
      return issueMeta(t, a);
    case "respond":
      return respondMeta(a);
    case "todowrite":
      return { kind: "plan", icon: "list-todo", done: "Updated the plan", running: "Updating the plan", target: null };
    case "skill":
      return { kind: "tool", icon: "sparkle", done: "Used a skill", running: "Using a skill", target: firstLine(a.skill ?? a.name) };
    default:
      return { kind: "tool", icon: "wrench", done: `Used ${t.name}`, running: `Using ${t.name}`, target: null };
  }
}

function verbFor(t: ToolCallBlock, m: ToolMeta): string {
  if (t.status === "error") return m.failure ? m.done : `Tried ${m.running.charAt(0).toLowerCase()}${m.running.slice(1)}`;
  return t.status === "running" ? m.running : m.done;
}

/** The muted detail after the verb: the call's target, or what went wrong when the result says. */
function RowTarget({ t, m }: { t: ToolCallBlock; m: ToolMeta }) {
  if (t.status === "error" && m.failure) return <span className="min-w-0 truncate text-note text-fault-ink/80">{m.failure}</span>;
  return m.target ? <span className="min-w-0 truncate font-mono text-note text-foreground/40">{m.target}</span> : null;
}

const titleCase = (id: unknown) => (typeof id === "string" && id ? id.charAt(0).toUpperCase() + id.slice(1) : "someone");
const channelName = (x: unknown) => (typeof x === "string" && x ? `#${x.replace(/^#/, "")}` : null);
const emojiFor = (feeling: unknown) => FEELINGS.find((f) => f.feeling === feeling)?.emoji ?? "";

/** The `channels` tool: what was said where. A reply names its channel only in the result. */
function channelMeta(t: ToolCallBlock, a: Record<string, unknown>): ToolMeta {
  const named = channelName(a.channel) ?? "a channel";
  const body = firstLine(a.body, 80);
  const row = (icon: string, done: string, running: string, target: string | null = null): ToolMeta => ({ kind: "comms", icon, done, running, target });
  switch (a.action) {
    case "post":
      return row("hash", `Posted in ${named}`, `Posting in ${named}`, body);
    case "reply": {
      const where = t.result?.match(/ in (#[\w-]+)/)?.[1];
      return row("message-square", where ? `Replied in ${where}` : "Replied in a thread", "Replying", body);
    }
    case "react":
      return row("smile", `Reacted ${emojiFor(a.feeling)}`.trim(), "Reacting");
    case "unreact":
      return row("smile", "Took back a reaction", "Taking back a reaction");
    case "read":
      return row("hash", `Read ${named}`, `Reading ${named}`);
    case "thread":
      return row("messages-square", "Read a thread", "Reading a thread");
    case "search":
      return row("search", "Searched the channels", "Searching the channels", quoted(a.q));
    case "list":
      return row("hash", "Listed the channels", "Listing the channels");
    case "create":
      return row("hash", `Created ${channelName(a.name) ?? "a channel"}`, `Creating ${channelName(a.name) ?? "a channel"}`, firstLine(a.purpose, 80));
    case "update":
      return row("hash", `Updated ${named}`, `Updating ${named}`);
    case "archive":
      return row("archive", `Archived ${named}`, `Archiving ${named}`);
    case "add_member":
      return row("user-plus", `Added ${titleCase(a.agent)} to ${named}`, `Adding ${titleCase(a.agent)} to ${named}`);
    case "remove_member":
      return row("user-minus", `Removed ${titleCase(a.agent)} from ${named}`, `Removing ${titleCase(a.agent)} from ${named}`);
    default:
      return row("hash", "Used the channels", "Using the channels");
  }
}

const ISSUE_STATUS: Record<string, string> = { backlog: "Backlog", todo: "Todo", in_progress: "In progress", in_review: "In review", done: "Done", canceled: "Canceled" };

/** The `issues` tool: a new issue's key is only in the result ("Filed KES-3 [todo] …"). */
function issueMeta(t: ToolCallBlock, a: Record<string, unknown>): ToolMeta {
  const issue = typeof a.issue === "string" && a.issue ? (/^[a-z][a-z0-9]*-\d+$/i.test(a.issue) ? a.issue.toUpperCase() : a.issue) : "an issue";
  const row = (done: string, running: string, target: string | null = null): ToolMeta => ({ kind: "issues", icon: "circle-dot", done, running, target });
  switch (a.action) {
    case "create": {
      const key = t.result?.match(/^Filed (\S+)/)?.[1];
      return row(key ? `Filed ${key}` : "Filed an issue", "Filing an issue", firstLine(a.title, 80));
    }
    case "update":
      return row(`Updated ${issue}`, `Updating ${issue}`, typeof a.status === "string" ? (ISSUE_STATUS[a.status] ?? a.status) : firstLine(a.title, 80));
    case "comment":
      return row(`Commented on ${issue}`, `Commenting on ${issue}`, firstLine(a.body, 80));
    case "get":
    case "comments":
      return row(`Read ${issue}`, `Reading ${issue}`);
    case "list":
      return row("Checked the issues", "Checking the issues", quoted(a.q));
    case "search":
      return row("Searched the issues", "Searching the issues", quoted(a.q));
    case "list_projects":
      return row("Listed the projects", "Listing the projects");
    case "create_project":
      return row(`Created project ${String(a.key ?? "")}`.trim(), "Creating a project", firstLine(a.name, 80));
    default:
      return row("Used the issues", "Using the issues");
  }
}

/** A listen session's one decision about the message that woke it. */
function respondMeta(a: Record<string, unknown>): ToolMeta {
  const reason = firstLine(a.reason, 80);
  const row = (icon: string, done: string, running: string, target: string | null): ToolMeta => ({ kind: "comms", icon, done, running, target });
  switch (a.decision) {
    case "silent":
      return row("eye-off", "Stayed quiet", "Staying quiet", reason);
    case "react":
      return row("smile", `Reacted ${emojiFor(a.feeling)}`.trim(), "Reacting", reason);
    case "reply":
      return row("message-square", "Replied in the thread", "Replying", firstLine(a.body, 80));
    case "join":
      return row("user-plus", "Joined the conversation", "Joining the conversation", reason);
    default:
      return row("message-square", "Answered the message", "Deciding how to answer", reason);
  }
}

/** A python result's leading status line: what happened in words, the notes after it, and the cell's output. */
export function pythonCell(text: string | undefined): { status: string | null; failure: string | null; notes: string[]; output: string } {
  const raw = text ?? "";
  const nl = raw.indexOf("\n");
  const head = nl < 0 ? raw : raw.slice(0, nl);
  if (!head.startsWith("status: ")) return { status: null, failure: null, notes: [], output: raw };
  const [status, ...rest] = head.slice("status: ".length).split(" · ");
  const notes = rest.filter((p) => !/^cell \d+$/.test(p) && p !== "no output");
  const output = nl < 0 ? "" : raw.slice(nl + 1);
  if (status === "success" || status === "running") return { status, failure: null, notes, output };
  const first = notes[0];
  const failure = status === "timeout" ? (first?.replace(/^stopped after/, "timed out after") ?? "timed out") : (first ?? status.replace(/_/g, " "));
  return { status, failure, notes: notes.slice(1), output };
}

const KIND_SUMMARY: Record<Kind, (count: number) => string> = {
  edit: (c) => (c === 1 ? "edited a file" : `edited ${c} files`),
  command: (c) => (c === 1 ? "ran a command" : `ran ${c} commands`),
  explore: () => "explored the workspace",
  web: (c) => (c === 1 ? "searched the web" : `ran ${c} web searches`),
  agent: (c) => (c === 1 ? "asked an agent" : `asked ${c} agents`),
  plan: () => "updated the plan",
  comms: () => "used channels",
  issues: () => "worked on issues",
  tool: (c) => (c === 1 ? "used a tool" : `used ${c} tools`),
};

function summarize(calls: ToolCallBlock[]): string {
  const counts = new Map<Kind, number>();
  for (const c of calls) {
    const k = toolMeta(c).kind;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([k, c]) => KIND_SUMMARY[k](c));
  let text = parts.slice(0, 3).join(", ");
  if (parts.length > 3) text += " and more";
  if (calls.some((c) => c.status === "error")) text += " · some steps didn’t go through";
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function Chevron({ open }: { open: boolean }) {
  return (
    <Icon
      name="chevron-right"
      weight="bold"
      className={cn(
        "ml-auto size-3 shrink-0 opacity-0 transition-[opacity,transform] duration-150 ease-out-soft group-hover/activity:opacity-100 group-focus-visible/activity:opacity-100",
        open && "rotate-90 opacity-100",
      )}
    />
  );
}

/** The output store's `[Saved as outputs["…"] …]` handle is for the model; the owner sees the preview alone. */
export function stripSaved(s: string): string {
  return s.replace(/^\[Saved as outputs\[[^\]]*\][^\n]*\n?/, "").replace(/\n…\n\[Saved as outputs\[[^\]]*\][^\n]*$/, "\n…");
}

function DiffBlock({ path, removed, added }: { path: string | null; removed: string; added: string }) {
  const rm = removed ? removed.split("\n") : [];
  const ad = added ? added.split("\n") : [];
  return (
    <div className="space-y-2">
      {path && <div className="truncate font-mono text-micro text-muted-foreground">{path}</div>}
      <div className="max-h-64 overflow-auto rounded-plate border border-border bg-surface-1 py-1 font-mono text-note">
        {rm.map((l, i) => (
          <div key={`r${i}`} className="flex gap-2 bg-fault/[0.08] px-2 leading-relaxed text-fault-ink dark:text-fault-ink/85">
            <span className="shrink-0 select-none text-fault-ink/70">-</span>
            <span className="whitespace-pre-wrap break-all">{l || " "}</span>
          </div>
        ))}
        {ad.map((l, i) => (
          <div key={`a${i}`} className="flex gap-2 bg-verifier/[0.08] px-2 leading-relaxed text-verifier-ink dark:text-verifier-ink/90">
            <span className="shrink-0 select-none text-verifier-ink/70">+</span>
            <span className="whitespace-pre-wrap break-all">{l || " "}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function PreBlock({ head, body }: { head?: string | null; body?: string | null }) {
  return (
    <div className="max-w-[720px] overflow-hidden rounded-plate bg-foreground/[0.035]">
      <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all px-3 py-2.5 font-mono text-note leading-[18px] text-foreground/55 [&::-webkit-scrollbar-track]:my-2 [&::-webkit-scrollbar-track]:bg-transparent">
        {head && <span className="text-foreground/85">{head}</span>}
        {head && body ? "\n\n" : null}
        {body}
      </pre>
    </div>
  );
}

function linkify(text: string) {
  const parts = text.split(/(https?:\/\/[^\s)]+)/g);
  return parts.map((p, i) =>
    i % 2 === 1 ? (
      <a
        key={i}
        href={p}
        target="_blank"
        rel="noreferrer"
        className="text-teal-600 underline decoration-teal-500/30 underline-offset-2 transition-colors hover:text-teal-500 dark:text-teal-400"
      >
        {p}
      </a>
    ) : (
      p
    ),
  );
}

function argLines(a: Record<string, unknown>): string {
  return Object.entries(a)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("\n");
}

export function TodoList({ todos }: { todos: Array<{ content?: string; status?: string; activeForm?: string }> }) {
  return (
    <div className="flex max-w-[720px] flex-col gap-1 py-0.5">
      {todos.map((t, i) => (
        <div key={i} className="flex items-start gap-2 text-body leading-5">
          <span
            className={cn(
              "mt-[5px] flex size-3 shrink-0 items-center justify-center rounded-chip border",
              t.status === "completed"
                ? "border-verifier/60 bg-verifier/80"
                : t.status === "in_progress"
                  ? "border-frontier/70"
                  : "border-border-strong",
            )}
          />
          <span
            className={cn(
              t.status === "completed" ? "text-foreground/40 line-through decoration-foreground/30" : "text-foreground/75",
              t.status === "in_progress" && "shimmer-text",
            )}
          >
            {t.status === "in_progress" ? (t.activeForm ?? t.content) : t.content}
          </span>
        </div>
      ))}
    </div>
  );
}

/** Expanded body for one call. */
function ToolDetails({ t, childTools }: { t: ToolCallBlock; childTools: ToolCallBlock[] }) {
  const a = parseToolInput(t);
  const n = t.name.toLowerCase();
  const result = t.result ? stripSaved(t.result) : null;
  const mcp = mcpParts(t.name);

  if (n === "python" || n === "ipython") return <PythonDetails t={t} />;
  if (t.status === "error") {
    return (
      <div className="flex flex-col gap-2">
        <p className="text-note leading-[18px] text-foreground/45">This step didn’t go through, so it was tried another way.</p>
        {result && <PreBlock body={result.slice(0, 4000)} />}
      </div>
    );
  }

  if (n === "edit" || n === "multiedit") {
    const edits = Array.isArray(a.edits) ? (a.edits as Array<Record<string, unknown>>) : [a];
    return (
      <div className="space-y-2">
        {edits.map((e, i) => (
          <DiffBlock
            key={i}
            path={i === 0 && typeof a.file_path === "string" ? a.file_path : null}
            removed={String(e.old_string ?? "")}
            added={String(e.new_string ?? "")}
          />
        ))}
      </div>
    );
  }
  if (n === "write") {
    return <DiffBlock path={typeof a.file_path === "string" ? a.file_path : null} removed="" added={String(a.content ?? "")} />;
  }
  if (n === "bash" || n === "powershell") {
    return <PreBlock head={typeof a.command === "string" ? `$ ${a.command}` : null} body={result} />;
  }
  if (n === "websearch" || n === "webfetch") {
    return result ? (
      <div className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-plate border border-border bg-surface-1 px-3 py-2.5 text-note leading-5 text-foreground/80">
        {linkify(result.slice(0, 8000))}
      </div>
    ) : (
      <PreBlock body={argLines(a)} />
    );
  }
  if (n === "todowrite" && Array.isArray(a.todos)) {
    return <TodoList todos={a.todos as Array<{ content?: string; status?: string; activeForm?: string }>} />;
  }
  if (kestrelTool(t.name) === "update_plan") {
    return <TodoList todos={planOf(t).map((p) => ({ content: p.step, status: p.status }))} />;
  }
  if (n === "task" || n === "agent") {
    return (
      <div className="flex flex-col gap-2">
        {childTools.length > 0 && (
          <div className="ml-1.75 border-l border-border pl-3.75">
            {childTools.map((c) => (
              <SubRow key={c.id} t={c} childTools={[]} />
            ))}
          </div>
        )}
        {typeof a.prompt === "string" && (
          <div className="max-w-[720px] rounded-plate bg-foreground/[0.035] px-3 py-2.5 text-note leading-5 text-foreground/60">
            <div className="k-kicker mb-1">Brief</div>
            <div className="line-clamp-6 whitespace-pre-wrap">{a.prompt}</div>
          </div>
        )}
        {result && (
          <div className="max-w-[720px] rounded-plate border border-border bg-surface-1 px-3 py-2.5 text-note leading-5 text-foreground/80">
            <div className="k-kicker mb-1">Report</div>
            <div className="max-h-80 overflow-auto">
              <Markdown text={result.slice(0, 20000)} />
            </div>
          </div>
        )}
      </div>
    );
  }
  if (kestrelTool(t.name) === "ask_user" && Array.isArray(a.questions)) {
    const answers = askAnswers(t);
    return (
      <div className="flex max-w-[720px] flex-col gap-3 py-0.5">
        {(a.questions as Array<{ question?: string }>).map((q, i) => (
          <div key={i} className="text-body leading-5">
            <div className="text-foreground/70">{q.question}</div>
            <div className="text-foreground/45">{answers?.[i] ?? (result ? firstLine(result, 200) : "Needs your reply")}</div>
          </div>
        ))}
      </div>
    );
  }
  if (mcp) {
    const entries = Object.entries(a);
    return (
      <div className="flex max-w-[720px] flex-col gap-2 py-0.5">
        {entries.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {entries.slice(0, 4).map(([k, v]) => (
              <span key={k} className="inline-flex max-w-full items-center gap-1 rounded-full bg-foreground/[0.05] px-2 py-0.5 text-note text-foreground/60">
                <span className="text-foreground/40">{k}</span>
                <span className="truncate font-mono text-micro">{typeof v === "string" ? v : JSON.stringify(v)}</span>
              </span>
            ))}
            {entries.length > 4 && <span className="px-1 py-0.5 text-note text-foreground/40">+{entries.length - 4} more</span>}
          </div>
        )}
        {result && <PreBlock body={result.slice(0, 4000)} />}
      </div>
    );
  }
  if (n === "read" && result) {
    return <PreBlock head={typeof a.file_path === "string" ? a.file_path : null} body={result.slice(0, 4000)} />;
  }
  return <PreBlock body={[argLines(a), result ? `\n${result.slice(0, 4000)}` : ""].join("")} />;
}

/** Channel and issue rows say everything in one line; they open only to show a failure. */
const ONE_LINE_KINDS = new Set<Kind>(["comms", "issues"]);

function hasDetails(t: ToolCallBlock): boolean {
  if (t.status === "error") return true;
  if (ONE_LINE_KINDS.has(toolMeta(t).kind)) return false;
  return Boolean(t.result) || Object.keys(parseToolInput(t)).length > 0;
}

const CODE_LINES = 8;
const LIVE_LINES = 12;
const sentence = (s: string) => {
  const t = s.charAt(0).toUpperCase() + s.slice(1);
  return /[.!?]$/.test(t) ? t : `${t}.`;
};

/** A python cell: what went wrong in words, the code (long cells fold to their first lines) and the output, live while it runs. */
function PythonDetails({ t }: { t: ToolCallBlock }) {
  const [allCode, setAllCode] = useState(false);
  const code = String(parseToolInput(t).code ?? "").replace(/\n+$/, "");
  const cell = pythonCell(t.result !== undefined ? stripSaved(t.result) : t.progress);
  const lines = code.split("\n");
  const folded = !allCode && lines.length > CODE_LINES;
  return (
    <div className="flex flex-col gap-2">
      {t.status === "error" && cell.failure && (
        <p data-python-failure className="text-note leading-[18px] text-foreground/60">
          {[cell.failure, ...cell.notes].map(sentence).join(" ")}
        </p>
      )}
      <div className="max-w-[720px] overflow-hidden rounded-plate bg-foreground/[0.035]">
        <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all px-3 py-2.5 font-mono text-note leading-[18px] text-foreground/55 [&::-webkit-scrollbar-track]:my-2 [&::-webkit-scrollbar-track]:bg-transparent">
          <span data-python-code className="text-foreground/85">{folded ? lines.slice(0, CODE_LINES).join("\n") : code}</span>
          {cell.output ? "\n\n" : null}
          {cell.output && <span data-python-output>{cell.output.slice(0, 8000)}</span>}
        </pre>
        {lines.length > CODE_LINES && (
          <button type="button" onClick={() => setAllCode((v) => !v)} className="px-3 pb-2 text-note text-foreground/40 transition-colors duration-150 hover:text-foreground/70">
            {folded ? `Show all ${lines.length} lines of code` : "Fold the code"}
          </button>
        )}
      </div>
    </div>
  );
}

/** The tail of a running cell's output, under its row, so the owner sees it without opening the row. */
function LiveOutput({ text }: { text: string }) {
  const tail = text.replace(/\n+$/, "").split("\n").slice(-LIVE_LINES).join("\n");
  return (
    <div className="max-w-[720px] overflow-hidden rounded-plate bg-foreground/[0.035]">
      <pre data-live-output className="max-h-60 overflow-hidden whitespace-pre-wrap break-all px-3 py-2 font-mono text-note leading-[18px] text-foreground/55">
        {tail}
      </pre>
    </div>
  );
}

/** One call row inside an expanded group. */
export function SubRow({ t, childTools }: { t: ToolCallBlock; childTools: ToolCallBlock[] }) {
  const [open, setOpen] = useState(false);
  const m = toolMeta(t);
  const running = t.status === "running";
  const expandable = hasDetails(t);
  return (
    <div className="w-full min-w-0">
      <button type="button" disabled={!expandable} onClick={() => setOpen((v) => !v)} aria-expanded={open} className={cn(ROW, "h-7 text-body")}>
        <Icon name={m.icon} className={cn("size-[15px] shrink-0", running && "animate-pulse text-foreground/70")} />
        <span className={cn("shrink-0", running && "shimmer-text")}>{verbFor(t, m)}</span>
        <RowTarget t={t} m={m} />
        {expandable && <Chevron open={open} />}
      </button>
      {open && (
        <div className="animate-fade-in pb-2 pt-0.5">
          <ToolDetails t={t} childTools={childTools} />
        </div>
      )}
    </div>
  );
}

/** A run of consecutive tool calls. One call shows verb + target; many show a summary. */
export function ActivityGroup({ calls, allTools }: { calls: ToolCallBlock[]; allTools: ToolCallBlock[] }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const single = calls.length === 1;
  const first = calls[0];
  const running = calls.some((c) => c.status === "running");
  const childrenOf = (t: ToolCallBlock) => allTools.filter((c) => c.parentToolUseId === t.id);
  const m = toolMeta(first);
  const iconName = single || running ? toolMeta(calls.find((c) => c.status === "running") ?? first).icon : m.icon;
  const runningCall = calls.find((c) => c.status === "running") ?? first;
  const rm = toolMeta(runningCall);
  const expandable = single ? hasDetails(first) || childrenOf(first).length > 0 : true;
  const kids = single ? childrenOf(first) : [];
  const liveChild = kids.find((c) => c.status === "running");
  const liveOutput = runningCall.status === "running" && /^i?python$/.test(runningCall.name) ? pythonCell(runningCall.progress).output : "";

  return (
    <div className="w-full min-w-0">
      <button type="button" aria-expanded={open} aria-controls={id} disabled={!expandable} onClick={() => setOpen((v) => !v)} className={ROW}>
        <Icon name={iconName} className={cn("size-[15px] shrink-0", running && "animate-pulse text-foreground/70")} />
        {single || running ? (
          <>
            <span className={cn("shrink-0", running && "shimmer-text")}>{verbFor(runningCall, rm)}</span>
            <RowTarget t={runningCall} m={rm} />
            {liveChild && (
              <span className="hidden min-w-0 truncate text-note text-foreground/35 @min-[30rem]:inline">
                · {verbFor(liveChild, toolMeta(liveChild)).toLowerCase()}
              </span>
            )}
          </>
        ) : (
          <span className="min-w-0 truncate">{summarize(calls)}</span>
        )}
        {expandable && <Chevron open={open} />}
      </button>
      {!open && liveOutput && (
        <div className="animate-fade-in pb-2 pl-5.75 pt-0.5">
          <LiveOutput text={liveOutput} />
        </div>
      )}
      {open && (
        <div id={id} className={cn("animate-fade-in", single ? "pb-2 pl-5.75 pt-0.5" : "ml-1.75 border-l border-border pl-3.75")}>
          {single ? (
            <ToolDetails t={first} childTools={kids} />
          ) : (
            calls.map((c) => <SubRow key={c.id} t={c} childTools={childrenOf(c)} />)
          )}
        </div>
      )}
    </div>
  );
}

/** update_plan renders as the checklist itself, always open: the owner reads a plan, not a log of plan edits. */
export function PlanBlock({ call }: { call: ToolCallBlock }) {
  const plan = planOf(call);
  const done = plan.filter((p) => p.status === "completed").length;
  return (
    <div className="w-full min-w-0">
      <div className={cn(ROW, "cursor-default hover:bg-transparent")}>
        <Icon name="list-todo" className={cn("size-[15px] shrink-0", call.status === "running" && "animate-pulse text-foreground/70")} />
        <span className="shrink-0">Plan</span>
        {plan.length > 0 && (
          <span className="min-w-0 truncate text-note tabular-nums text-foreground/40">
            {done} of {plan.length} done
          </span>
        )}
      </div>
      <div className="pb-1 pl-[23px]">
        <TodoList todos={plan.map((p) => ({ content: p.step, status: p.status }))} />
      </div>
    </div>
  );
}

/** Collapsed reasoning row . */
export function ThinkingRow({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  const clean = text.replace(/\n{2,}/g, "\n").trim();
  const firstLineText = clean.split("\n")[0]?.replace(/[*_#`]/g, "") ?? "";
  return (
    <div className="w-full min-w-0">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={ROW}>
        <Icon name="brain" className="size-[15px] shrink-0" />
        <span className={cn("shrink-0", live && "shimmer-text")}>Thinking</span>
        {!open && firstLineText && <span className="min-w-0 truncate text-foreground/35">{firstLineText}</span>}
        <Chevron open={open} />
      </button>
      {open && (
        <div className="ml-[7px] animate-fade-in border-l border-border/60 py-1 pl-[15px] text-body leading-5 text-foreground/50 [&_p]:my-0.5 [&_strong]:text-foreground/70">
          <Markdown text={clean} />
        </div>
      )}
    </div>
  );
}
