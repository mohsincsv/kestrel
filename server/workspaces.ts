import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { BrowseDirEntry, FileTreeNode, Workspace } from "../shared/types.js";

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  "dist",
  "build",
  "target",
  ".turbo",
  ".cache",
  ".DS_Store",
]);

const INSTRUCTION_CANDIDATES = [
  "CLAUDE.md",
  "CLAUDE.local.md",
  ".claude/CLAUDE.md",
  "AGENTS.md",
  "AGENTS.override.md",
  ".cursorrules",
  ".cursor/rules",
  "GEMINI.md",
  ".kestrel/MISSION.md",
  ".kestrel/BOARD.md",
];

export function detectGitBranch(dirPath: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: dirPath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Adds `.kestrel/` to the repo's private exclude file, never the project's `.gitignore`, so the attachments, pages and
 * triggers Kestrel writes into a workspace stay out of `git status`. Leaves alone a folder outside a git work tree, a
 * machine without git, and a repo where any rule already ignores `.kestrel/`. Never throws.
 */
export function ensureKestrelExcluded(dirPath: string): void {
  const git = (args: string[]) => spawnSync("git", args, { cwd: dirPath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500 });
  try {
    if (git(["check-ignore", "-q", "--no-index", ".kestrel/x"]).status !== 1) return;
    const where = git(["rev-parse", "--git-path", "info/exclude"]);
    if (where.status !== 0 || !where.stdout.trim()) return;
    const file = resolve(dirPath, where.stdout.trim());
    mkdirSync(dirname(file), { recursive: true });
    const before = existsSync(file) ? readFileSync(file, "utf8") : "";
    appendFileSync(file, `${before && !before.endsWith("\n") ? "\n" : ""}# Kestrel's own files (attachments, pages, triggers)\n.kestrel/\n`);
  } catch {
    // The workspace works the same without the entry.
  }
}

export function detectInstructionFiles(dirPath: string): string[] {
  const found: string[] = [];
  for (const rel of INSTRUCTION_CANDIDATES) {
    if (existsSync(join(dirPath, rel))) {
      found.push(rel);
    }
  }
  return found;
}

export function createWorkspaceRecord(rawPath: string): Workspace {
  const expanded = rawPath.trim().startsWith("~/")
    ? join(homedir(), rawPath.trim().slice(2))
    : rawPath.trim() === "~"
      ? homedir()
      : rawPath.trim();
  const abs = resolve(expanded);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw new Error(`Directory does not exist: ${abs}`);
  }
  const canonical = realpathSync(abs);
  ensureKestrelExcluded(canonical);
  const now = new Date().toISOString();
  return {
    id: `ws-${randomUUID().slice(0, 8)}`,
    name: basename(canonical) || canonical,
    path: canonical,
    gitBranch: detectGitBranch(canonical),
    instructionFiles: detectInstructionFiles(canonical),
    createdAt: now,
    lastOpenedAt: now,
  };
}

export function refreshWorkspaceMetadata(ws: Workspace): Workspace {
  if (!existsSync(ws.path)) return ws;
  ensureKestrelExcluded(ws.path);
  return {
    ...ws,
    gitBranch: detectGitBranch(ws.path),
    instructionFiles: detectInstructionFiles(ws.path),
  };
}

export function resolveContainedFile(
  workspacePath: string,
  relPath: string,
): string {
  const rootReal = realpathSync(workspacePath);
  const cleaned = relPath.replace(/^\/+/, "");
  const target = resolve(rootReal, cleaned);
  const rel = relative(rootReal, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("Path escapes workspace root");
  }
  if (existsSync(target)) {
    const targetReal = realpathSync(target);
    const relReal = relative(rootReal, targetReal);
    if (relReal.startsWith("..") || isAbsolute(relReal)) {
      throw new Error("Symlink target escapes workspace root");
    }
  }
  return target;
}

export function buildWorkspaceTree(
  workspacePath: string,
  maxDepth = 4,
  maxNodes = 650,
): FileTreeNode[] {
  let count = 0;

  function walk(dir: string, relBase: string, depth: number): FileTreeNode[] {
    if (depth > maxDepth || count >= maxNodes) return [];
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }

    const dirs: FileTreeNode[] = [];
    const files: FileTreeNode[] = [];

    for (const ent of entries) {
      if (count >= maxNodes) break;
      if (SKIP_DIRS.has(ent.name)) continue;
      if (ent.isSymbolicLink()) continue;
      const full = join(dir, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;

      if (ent.isDirectory()) {
        count += 1;
        const children = depth < maxDepth ? walk(full, rel, depth + 1) : [];
        dirs.push({ name: ent.name, path: rel, kind: "dir", children });
      } else if (ent.isFile()) {
        count += 1;
        let size = 0;
        try {
          size = statSync(full).size;
        } catch {
          size = 0;
        }
        files.push({ name: ent.name, path: rel, kind: "file", size });
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));
    return [...dirs, ...files];
  }

  return walk(workspacePath, "", 0);
}

const MAX_READ_BYTES = 512 * 1024;

export function readWorkspaceFile(
  workspacePath: string,
  relPath: string,
): { path: string; content: string; size: number; truncated: boolean } {
  const target = resolveContainedFile(workspacePath, relPath);
  const st = statSync(target);
  if (!st.isFile()) {
    throw new Error("Target is not a file");
  }
  const truncated = st.size > MAX_READ_BYTES;
  const buf = readFileSync(target);
  const slice = truncated ? buf.subarray(0, MAX_READ_BYTES) : buf;
  return {
    path: relPath,
    content: slice.toString("utf8"),
    size: st.size,
    truncated,
  };
}

export function writeWorkspaceFile(
  workspacePath: string,
  relPath: string,
  content: string,
): { path: string; size: number } {
  const target = resolveContainedFile(workspacePath, relPath);
  writeFileSync(target, content, "utf8");
  return { path: relPath, size: Buffer.byteLength(content, "utf8") };
}

export function browseDirectory(inputPath?: string): {
  currentPath: string;
  parentPath: string | null;
  quickRoots: Array<{ label: string; path: string }>;
  entries: BrowseDirEntry[];
} {
  const home = homedir();
  const quickRoots = [
    { label: "Home", path: home },
    { label: "Projects", path: join(home, "personal_projects") },
    { label: "Research", path: join(home, "personal_projects", "research") },
    { label: "Desktop", path: join(home, "Desktop") },
    { label: "Downloads", path: join(home, "Downloads") },
  ].filter((r) => existsSync(r.path));

  const target = inputPath?.trim()
    ? resolve(
        inputPath.trim().startsWith("~/")
          ? join(home, inputPath.trim().slice(2))
          : inputPath.trim(),
      )
    : existsSync(join(home, "personal_projects"))
      ? join(home, "personal_projects")
      : home;

  const currentPath =
    existsSync(target) && statSync(target).isDirectory() ? target : home;
  const parent = resolve(currentPath, "..");
  const parentPath = parent === currentPath ? null : parent;

  const entries: BrowseDirEntry[] = [];
  try {
    const raw = readdirSync(currentPath, { withFileTypes: true });
    for (const ent of raw) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      const full = join(currentPath, ent.name);
      entries.push({
        name: ent.name,
        path: full,
        isGitRepo: existsSync(join(full, ".git")),
        hasClaudeMd:
          existsSync(join(full, "CLAUDE.md")) ||
          existsSync(join(full, "AGENTS.md")),
      });
    }
  } catch {
    // Unreadable directory returns empty list
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { currentPath, parentPath, quickRoots, entries };
}

export async function pickNativeFolder(): Promise<string | null> {
  if (process.platform !== "darwin") {
    throw new Error("Native folder dialog is currently macOS-only");
  }
  try {
    const { stdout } = await execFileAsync("osascript", [
      "-e",
      'POSIX path of (choose folder with prompt "Select a local folder for Kestrel")',
    ]);
    const picked = stdout.trim().replace(/\/+$/, "");
    return picked || null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("User canceled") || msg.includes("-128")) {
      return null;
    }
    throw err;
  }
}
