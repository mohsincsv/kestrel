// What the swarm monitor and the swarm graph share: thread states, how long settled threads stay listed, and the
// words for what a session is doing.

/** A thread's state on the swarm monitor, five. */
export type SwarmThreadState = "working" | "waiting" | "done" | "failed" | "stopped";

/** The session kinds the panel lists: chats, and channel conversations (replies and trigger wakes). */
export type SwarmThreadKind = "chat" | "conversation";

export interface SwarmThread {
  sessionId: string;
  kind: SwarmThreadKind;
  agentId: string;
  agentName: string;
  /** The chat's title, or the channel a conversation runs in ("#general"). */
  title: string | null;
  state: SwarmThreadState;
  /** What a working thread is doing ("Running code", "Woken by trigger"); null otherwise. */
  activity: string | null;
  /** When the thread entered its state, in ms since the epoch. */
  since: number;
}

export interface SwarmMonitorWorkspace {
  workspaceId: string;
  name: string;
  threads: SwarmThread[];
}

/** GET /api/swarm/monitor */
export interface SwarmMonitorView {
  workspaces: SwarmMonitorWorkspace[];
}

/** How long a finished, failed or stopped thread stays on the panel. */
export const SWARM_MONITOR_KEEP_MS = 30 * 60_000;

/** The order threads sort in: the ones that need the owner first. */
export const SWARM_THREAD_ORDER: Record<SwarmThreadState, number> = { waiting: 0, failed: 1, done: 2, working: 3, stopped: 4 };

const TOOL_ACTIVITY: Record<string, string> = {
  read: "Reading files",
  grep: "Searching files",
  find: "Searching files",
  ls: "Looking through files",
  edit: "Editing files",
  write: "Writing files",
  bash: "Running a command",
  python: "Running code",
  agents: "Working with the crew",
  tasks: "Starting a task",
  channels: "Posting in a channel",
  issues: "Working on issues",
  respond: "Reading a channel",
  documents: "Editing a document",
  ask_user: "Asking you a question",
  goal: "Setting a goal",
  update_plan: "Updating the plan",
  memory: "Remembering",
  board: "Updating the board",
  Task: "Working with the crew",
  Bash: "Running a command",
  Read: "Reading files",
  Edit: "Editing files",
  Write: "Writing files",
  Grep: "Searching files",
  Glob: "Searching files",
};

/** The words for what a session is doing while a tool runs, shared by the swarm monitor and the swarm graph's lead. */
export function toolActivity(name: string): string {
  return TOOL_ACTIVITY[name] ?? TOOL_ACTIVITY[name.replace(/^mcp__[^_]+__/, "")] ?? "Using a tool";
}
