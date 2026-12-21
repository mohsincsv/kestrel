// Kestrel's own tools (memory, board, workspace_init, notify), shared by both engines: the Claude Code
// engine reaches them through the MCP server (kestrel-mcp.ts), the pi engine through bridge extensions.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ToolOutcome {
  text: string;
  isError?: boolean;
}

/** Where a call reads and writes: `home` is KESTREL_HOME, `workspace` the chat's folder ("" when unknown). */
export interface ToolEnv {
  home: string;
  workspace: string;
}

const ok = (text: string): ToolOutcome => ({ text });
const fail = (text: string): ToolOutcome => ({ text, isError: true });

export const TOOL_TEXT = {
  memory: {
    description:
      "Durable facts about the owner and their world, shared by every Kestrel agent. Three tiers: 'profile' (stable facts you should keep in mind every turn: who they are, how they like to work), 'note' (useful facts that are not core, the default), 'log' (a dated entry of what happened today). Actions: 'write' saves a fact (give `fact`, optional `tier`); 'forget' removes a fact (give the exact `fact` text); 'recall' searches all memory for a word or phrase (give `query`). Write only things worth knowing in a future conversation; check with recall before writing to avoid duplicates.",
    action: "What to do.",
    tier: "Where to save (write) or look (forget). Default for write: note.",
    fact: "The fact, as one short sentence. Needed for write and forget.",
    query: "Word or phrase to search for. Needed for recall.",
  },
  board: {
    description:
      "The workspace's live status board (`.kestrel/BOARD.md`): a short snapshot of where the work stands, not a history. 'read' returns the whole board. 'update' changes one section: give `section` (for example \"Working on\"), `items` (one-line bullets, each with a link to its evidence), and `mode` ('replace' rewrites the section, 'append' adds to it). Other sections are left alone. Keep it current as you work, so the owner and other agents can see the state at a glance.",
    section: "Section name without the ##, e.g. \"Findings\". Created if missing.",
    items: "Bullets for the section, one line each.",
    mode: "Default: replace.",
  },
  workspace_init: {
    description:
      "Set up the workspace's memory files in `.kestrel/`. Use template 'research' for investigations (mission, board, source registry, runs, decisions) or 'product' for building something (product brief, board, specs, releases, decisions). Never overwrites files that already exist; tells you what was created and what was already there. Do this once at the start of a new workspace, then read `.kestrel/README.md`.",
    template: "Which kind of work this workspace is for.",
  },
  notify: {
    description:
      "Send the owner a short alert (a toast with a sound). Use it sparingly, only for results worth interrupting them for: a finished run, a surprising finding, a blocker. Not for progress chatter.",
    title: "A few words.",
    body: "One or two sentences of detail.",
  },
} as const;

export type MemoryArgs = { action: "write" | "forget" | "recall"; tier?: "profile" | "note" | "log"; fact?: string; query?: string };
export type BoardArgs = { action: "read" | "update"; section?: string; items?: string[]; mode?: "replace" | "append" };
export type WorkspaceInitArgs = { template: "research" | "product" };

function readLines(file: string): string[] {
  try {
    return fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return [];
  }
}
function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}
const bullet = (s: string) => `- ${oneLine(s)}`;

// ---------- memory ----------

const TIER_FILE = { profile: "profile.md", note: "notes.md" } as const;

function memoryFiles(dir: string): string[] {
  const files = ["profile.md", "notes.md"].map((f) => path.join(dir, f));
  const logDir = path.join(dir, "log");
  try {
    for (const f of fs.readdirSync(logDir).sort()) if (f.endsWith(".md")) files.push(path.join(logDir, f));
  } catch {}
  return files.filter((f) => fs.existsSync(f));
}

function pad(n: number) {
  return String(n).padStart(2, "0");
}

/** The owner's profile tier (`memory/profile.md`), trimmed; "" when there is none. */
export function memoryProfile(home: string): string {
  try {
    return fs.readFileSync(path.join(home, "memory", "profile.md"), "utf8").trim();
  } catch {
    return "";
  }
}

export function memoryTool(env: ToolEnv, args: MemoryArgs): ToolOutcome {
  const dir = path.join(env.home, "memory");
  const rel = (f: string) => path.relative(dir, f);

  if (args.action === "write") {
    const fact = oneLine(args.fact || "");
    if (!fact) return fail("write needs a non-empty `fact`.");
    const tier = args.tier || "note";
    let file: string;
    let line: string;
    if (tier === "log") {
      const d = new Date();
      const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      file = path.join(dir, "log", `${day}.md`);
      line = `- ${pad(d.getHours())}:${pad(d.getMinutes())} ${fact}`;
    } else {
      file = path.join(dir, TIER_FILE[tier]);
      line = bullet(fact);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = readLines(file);
    // Dedupe: exact duplicate fact text (log entries compare without the time prefix).
    const strip = (l: string) => (tier === "log" ? l.replace(/^- \d{2}:\d{2} /, "- ") : l);
    if (lines.some((l) => strip(l) === strip(line))) return ok(`Already remembered in ${rel(file)}: ${fact}`);
    const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const sep = existing === "" || existing.endsWith("\n") ? "" : "\n";
    fs.appendFileSync(file, `${sep}${line}\n`);
    return ok(`Remembered in ${rel(file)}: ${fact}`);
  }

  if (args.action === "forget") {
    const fact = oneLine(args.fact || "");
    if (!fact) return fail("forget needs the exact `fact` text to remove.");
    const files = args.tier
      ? memoryFiles(dir).filter((f) => (args.tier === "log" ? rel(f).startsWith("log") : rel(f) === TIER_FILE[args.tier as "profile" | "note"]))
      : memoryFiles(dir);
    const body = (l: string) => l.replace(/^- (\d{2}:\d{2} )?/, "").trim();
    let removed = 0;
    const close: string[] = [];
    const words = fact.toLowerCase().split(/\W+/).filter((w) => w.length > 2);
    for (const f of files) {
      const lines = readLines(f);
      const kept = lines.filter((l) => {
        if (!l.startsWith("- ")) return true;
        if (body(l) === fact) {
          removed++;
          return false;
        }
        const lb = body(l).toLowerCase();
        if (lb.includes(fact.toLowerCase()) || fact.toLowerCase().includes(lb) || (words.length && words.filter((w) => lb.includes(w)).length >= Math.max(1, Math.ceil(words.length / 2))))
          close.push(`${rel(f)}: ${l}`);
        return true;
      });
      if (kept.length !== lines.length) fs.writeFileSync(f, kept.join("\n"));
    }
    if (removed) return ok(`Forgot ${removed} entr${removed === 1 ? "y" : "ies"} matching: ${fact}`);
    return fail(
      close.length
        ? `No entry matches exactly. Close matches (repeat one exactly to remove it):\n${close.slice(0, 10).join("\n")}`
        : `No entry matches "${fact}". Use recall to see what is stored.`,
    );
  }

  const q = oneLine(args.query || "").toLowerCase();
  if (!q) return fail("recall needs a `query`.");
  const hits: string[] = [];
  for (const f of memoryFiles(dir))
    for (const l of readLines(f)) if (l.trim() && l.toLowerCase().includes(q)) hits.push(`${rel(f)}: ${l}`);
  if (!hits.length) return ok(`Nothing in memory matches "${args.query}".`);
  const shown = hits.slice(0, 20);
  return ok(shown.join("\n") + (hits.length > 20 ? `\n(${hits.length - 20} more matches not shown; narrow the query)` : ""));
}

// ---------- board ----------

export function boardFile(workspace: string): string {
  return path.join(workspace, ".kestrel", "BOARD.md");
}

export function readBoard(workspace: string): string | null {
  try {
    return fs.readFileSync(boardFile(workspace), "utf8").trim();
  } catch {
    return null;
  }
}

function updateBoard(text: string, section: string, items: string[], mode: "replace" | "append"): string {
  const heading = `## ${section.replace(/^#+\s*/, "").trim()}`;
  const lines = text.split("\n");
  const newBullets = items.map((i) => (i.trim().startsWith("- ") ? bullet(i.trim().slice(2)) : bullet(i)));
  const start = lines.findIndex((l) => l.trim().toLowerCase() === heading.toLowerCase());
  if (start === -1) {
    const base = text.replace(/\s+$/, "");
    return `${base}${base ? "\n\n" : ""}${heading}\n${newBullets.join("\n")}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^#{1,2} /.test(lines[i])) { end = i; break; }
  const body = lines.slice(start + 1, end);
  // Keep non-bullet prose, drop empty placeholder bullets.
  const isBullet = (l: string) => /^\s*[-*] /.test(l) || l.trim() === "-";
  let kept: string[];
  if (mode === "replace") kept = body.filter((l) => !isBullet(l) && l.trim() !== "");
  else kept = body.filter((l) => !(l.trim() === "-" || l.trim() === "- "));
  while (kept.length && kept[kept.length - 1].trim() === "") kept.pop();
  const trailingBlank = end < lines.length;
  const out = [...lines.slice(0, start + 1), ...kept, ...newBullets, ...(trailingBlank ? [""] : []), ...lines.slice(end)];
  return out.join("\n").replace(/\n*$/, "\n");
}

export function boardTool(env: ToolEnv, args: BoardArgs): ToolOutcome {
  if (!env.workspace) return fail("KESTREL_WORKSPACE is not set, so there is no workspace board.");
  const file = boardFile(env.workspace);
  const exists = fs.existsSync(file);
  if (args.action === "read") {
    return exists ? ok(fs.readFileSync(file, "utf8")) : ok("This workspace has no board yet. Call workspace_init (template research or product) to create one.");
  }
  if (!args.section?.trim()) return fail("update needs a `section` (for example \"Working on\").");
  if (!args.items) return fail("update needs `items` (an array of one-line bullets).");
  if (!exists) return fail("This workspace has no board yet. Call workspace_init (template research or product) first.");
  const next = updateBoard(fs.readFileSync(file, "utf8"), args.section, args.items, args.mode || "replace");
  fs.writeFileSync(file, next);
  return ok(`Board updated (${args.mode || "replace"}) under "## ${args.section}".\n\n${next}`);
}

// ---------- workspace_init ----------

const TEMPLATES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "templates");

function listFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, base));
    else out.push(path.relative(base, p));
  }
  return out.sort();
}

export function workspaceInit(env: ToolEnv, args: WorkspaceInitArgs): ToolOutcome {
  if (!env.workspace) return fail("KESTREL_WORKSPACE is not set.");
  const src = path.join(TEMPLATES_DIR, args.template);
  if (!fs.existsSync(src)) return fail(`Template "${args.template}" was not found at ${src}.`);
  const dest = path.join(env.workspace, ".kestrel");
  const created: string[] = [];
  const existed: string[] = [];
  for (const rel of listFiles(src)) {
    const to = path.join(dest, rel);
    if (fs.existsSync(to)) { existed.push(rel); continue; }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(src, rel), to);
    created.push(rel);
  }
  return ok(
    `Template "${args.template}" applied to ${dest}\nCreated: ${created.join(", ") || "(none)"}\nAlready existed (left untouched): ${existed.join(", ") || "(none)"}\nRead .kestrel/README.md first.`,
  );
}
