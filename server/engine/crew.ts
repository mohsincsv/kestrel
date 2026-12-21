import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MODEL_TIER_CONFIG } from "../../shared/agents.js";
import type { ChatEngineId, ModelTier } from "../../shared/types.js";
import { memoryProfile, readBoard } from "../extensions/kestrel-tools.js";

// Builds the per-run setup for the Claude Code engine: the lead's system prompt,
// the specialist crew (Claude Code subagents), Kestrel's own tool server, and the
// flags that keep the owner's global Claude setup out of Kestrel's runs.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const AGENTS_DIR = join(ROOT, "agents");
export const KESTREL_HOME = process.env.KESTREL_HOME || join(homedir(), ".kestrel");
const RUNS_DIR = join(KESTREL_HOME, "runs");
const CONFIG_FILE = join(KESTREL_HOME, "config.json");

export interface KestrelConfig {
  ownerName: string | null;
  leadName: string | null;
  /** true = run Claude with Kestrel's own setup only (no global CLAUDE.md, hooks, MCP). */
  kestrelOnly: boolean;
  /** The engine a new chat starts on when its creator names none: Kestrel's own (pi) or Claude Code. */
  defaultEngine: ChatEngineId;
}

export interface RosterEntry {
  id: string;
  name: string;
  role?: string;
  description: string;
  model?: string;
  persona: string;
  /** pi engine: "persistent" keeps one session per chat for this specialist; absent or "invocation" starts a fresh one per job. */
  sessionMode?: "persistent" | "invocation";
}

export interface Roster {
  lead: { id: string; name: string; persona: string };
  specialists: RosterEntry[];
}

export function readConfig(): KestrelConfig {
  const fallback: KestrelConfig = { ownerName: null, leadName: null, kestrelOnly: true, defaultEngine: "pi" };
  try {
    const cfg = { ...fallback, ...(JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Partial<KestrelConfig>) };
    return { ...cfg, defaultEngine: cfg.defaultEngine === "claude-code" ? "claude-code" : "pi" };
  } catch {
    return fallback;
  }
}

export function writeConfig(patch: Partial<KestrelConfig>): KestrelConfig {
  const next = { ...readConfig(), ...patch };
  mkdirSync(KESTREL_HOME, { recursive: true });
  // Written to a temp file and renamed, so a reader never sees half a file (a u12 poll once did).
  const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2));
  renameSync(tmp, CONFIG_FILE);
  return next;
}

export function readRoster(): Roster {
  return JSON.parse(readFileSync(join(AGENTS_DIR, "roster.json"), "utf8")) as Roster;
}

function readPersona(rel: string): string {
  const raw = readFileSync(join(AGENTS_DIR, rel), "utf8");
  return raw.replace(/<!--[\s\S]*?-->\s*/g, "").trim();
}

/** The names persona placeholders take. */
export function crewNames(ownerFallback: string | null): { owner: string; lead: string } {
  const cfg = readConfig();
  return { owner: cfg.ownerName || ownerFallback || "the owner", lead: cfg.leadName || readRoster().lead.name };
}

/** A specialist's persona from its PERSONA.md, placeholders filled. */
export function specialistPersona(entry: RosterEntry, names: { owner: string; lead: string }): string {
  return fill(readPersona(entry.persona), names.owner, names.lead);
}

/** The pi tier for a specialist: the tier whose Claude Code model matches the entry's `model`, so both engines pick the same weight class. */
export function rosterTier(entry: RosterEntry): ModelTier | undefined {
  return (Object.keys(MODEL_TIER_CONFIG) as ModelTier[]).find((t) => MODEL_TIER_CONFIG[t].cliModel === entry.model);
}

export function leadName(): string {
  return readConfig().leadName || readRoster().lead.name;
}

function fill(text: string, owner: string, lead: string): string {
  return text.replaceAll("{{OWNER}}", owner).replaceAll("{{AGENT_NAME}}", lead);
}

/** A crew member's persona with names filled in: the lead's PERSONA.md for the lead, the specialist's own otherwise. */
export function agentPersona(agentId: string, ownerFallback: string | null): string {
  const cfg = readConfig();
  const roster = readRoster();
  const entry = agentId === roster.lead.id ? roster.lead : roster.specialists.find((s) => s.id === agentId);
  if (!entry) throw new Error(`"${agentId}" is not on the crew roster`);
  return fill(readPersona(entry.persona), cfg.ownerName || ownerFallback || "the owner", cfg.leadName || roster.lead.name);
}

function workspaceContext(workspacePath: string, liveContext: boolean): string {
  if (liveContext) {
    return "Kestrel sends the workspace board and what you know about the owner in a hidden context message before a turn whenever they change; the newest copy is current. If the workspace has a `.kestrel/` folder, read `.kestrel/README.md` before starting work.";
  }
  if (!existsSync(join(workspacePath, ".kestrel"))) {
    return "This workspace has no `.kestrel/` memory folder yet. If the owner starts real research or product work here, offer to set one up with `workspace_init`.";
  }
  const parts = ["This workspace keeps its memory in `.kestrel/`. Read `.kestrel/README.md` and `.kestrel/BOARD.md` before starting work."];
  const board = readBoard(workspacePath);
  if (board) parts.push(`Current board:\n\n${board.slice(0, 4000)}`);
  return parts.join("\n\n");
}

export interface LeadPromptOptions {
  workspacePath: string;
  ownerFallback: string | null;
  crewHowTo: string;
  toolsNote: string;
  /** The pi engine builds the prompt once per session, so the board and memory profile arrive as a context message instead (bridge/extensions/context.ts). */
  liveContext?: boolean;
}

export function leadSystemPrompt(opts: LeadPromptOptions): string {
  const roster = readRoster();
  const { owner, lead } = crewNames(opts.ownerFallback);
  const crewList = roster.specialists
    .map((s) => `- **${s.name}** (\`${s.id}\`, ${s.role ?? "specialist"}): ${s.description}`)
    .join("\n");
  const profile = opts.liveContext ? "" : memoryProfile(KESTREL_HOME);
  return [
    fill(readPersona(roster.lead.persona), owner, lead),
    `## Your crew right now\n\n${opts.crewHowTo}\n\n${crewList}`,
    profile ? `## What you know about ${owner}\n\n${profile}` : "",
    `## This workspace\n\nPath: \`${opts.workspacePath}\`\n\n${workspaceContext(opts.workspacePath, Boolean(opts.liveContext))}`,
    `## Where you're running\n\nYou're running inside Kestrel, a local app on the owner's Mac. The owner sees your replies in a chat window, and Kestrel shows each tool step as a collapsed activity row, so you don't need to describe steps one by one. ${opts.toolsNote}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export interface RunSetup {
  args: string[];
  systemPromptFile: string;
}

/** Writes this run's prompt, crew and tool-server files and returns the CLI flags for them. */
export function buildRunSetup(opts: { chatId: string; workspacePath: string; apiUrl: string; ownerFallback: string | null }): RunSetup {
  const cfg = readConfig();
  const roster = readRoster();
  const { owner, lead } = crewNames(opts.ownerFallback);
  mkdirSync(RUNS_DIR, { recursive: true });

  const system = leadSystemPrompt({
    workspacePath: opts.workspacePath,
    ownerFallback: opts.ownerFallback,
    crewHowTo: `Hand a specialist work with the Agent tool, using its id as the agent type. They can't see this chat, so the brief carries everything they need. ${owner} sees each hand-off as a row with the specialist's status and report.`,
    toolsNote: [
      "Kestrel's own tools come from its tool server: `memory`, `board`, `workspace_init`, `goal`, `ask_user` and `notify`, plus six more.",
      `- \`python\` runs code in this chat's own Python kernel. Variables stay put between calls and the working folder is the workspace. Use it for numbers, data and quick checks instead of working them out in your head.`,
      `- \`channels\` reads and posts in Kestrel's channels, where ${owner} and the crew talk outside chats. You post as yourself, and only what you post there reaches the channel.`,
      "- `issues` files, updates and comments on the workspace's issues.",
      `- \`update_plan\` keeps a short checklist for work with several steps. Send the whole plan every time. ${owner} sees it as a checklist.`,
      "- `set_session_name` gives this chat a short title once the topic is clear.",
      `- \`documents\` reads and writes ${owner}'s documents, the Markdown pages they open in Kestrel's canvas. Put drafts and write-ups they'll read there instead of a long reply, charts and graphs included, then name the document in one line.`,
    ].join("\n"),
  });
  const systemPromptFile = join(RUNS_DIR, `${opts.chatId}.system.md`);
  writeFileSync(systemPromptFile, system);

  const agents: Record<string, { description: string; prompt: string; model?: string }> = {};
  for (const s of roster.specialists) {
    agents[s.id] = {
      description: `${s.name}: ${s.description}`,
      prompt: fill(readPersona(s.persona), owner, lead),
      ...(s.model ? { model: s.model } : {}),
    };
  }
  const agentsFile = join(RUNS_DIR, `${opts.chatId}.agents.json`);
  writeFileSync(agentsFile, JSON.stringify(agents, null, 2));

  const mcpFile = join(RUNS_DIR, `${opts.chatId}.mcp.json`);
  writeFileSync(
    mcpFile,
    JSON.stringify(
      {
        mcpServers: {
          kestrel: {
            command: join(ROOT, "node_modules", ".bin", "tsx"),
            args: [join(ROOT, "server", "extensions", "kestrel-mcp.ts")],
            env: {
              KESTREL_API: opts.apiUrl,
              KESTREL_CHAT_ID: opts.chatId,
              KESTREL_WORKSPACE: opts.workspacePath,
              KESTREL_HOME,
            },
          },
        },
      },
      null,
      2,
    ),
  );

  // Kestrel's own settings (permissions, hooks), separate from the owner's global ones.
  const settingsFile = join(KESTREL_HOME, "settings.json");
  if (!existsSync(settingsFile)) {
    writeFileSync(settingsFile, JSON.stringify({ permissions: { allow: ["mcp__kestrel"] } }, null, 2));
  }

  const args = [
    "--append-system-prompt-file", systemPromptFile,
    "--agents", agentsFile,
    "--mcp-config", mcpFile,
    "--settings", settingsFile,
    "--allowedTools", "mcp__kestrel",
  ];
  if (cfg.kestrelOnly) args.push("--setting-sources", "project,local", "--strict-mcp-config");
  return { args, systemPromptFile };
}
