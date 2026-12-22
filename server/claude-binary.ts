import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where the official Claude Code app is, or null when it is not installed. */
export function resolveClaudeBinary(): string | null {
  const home = homedir();
  const candidates = [
    process.env.KESTREL_CLAUDE_BIN,
    join(home, ".bun", "bin", "claude"),
    join(home, ".local", "bin", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  try {
    const resolved = execFileSync("which", ["claude"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return resolved || null;
  } catch {
    return null;
  }
}
