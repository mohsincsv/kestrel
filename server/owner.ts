import { getClaudeAuthStatus } from "./claude-bridge.js";
import { readConfig } from "./engine/crew.js";

// The owner's first name when Kestrel's config has none comes from the Claude login. Looked up once,
// and only when the config lacks it, because the lookup spawns the `claude` CLI.

let fromAuth: string | null = null;

export function startOwnerLookup(): void {
  if (readConfig().ownerName) return;
  void getClaudeAuthStatus()
    .then((a) => {
      fromAuth = a.orgName?.trim().split(/\s+/)[0] || null;
    })
    .catch(() => {});
}

export function ownerFallback(): string | null {
  return fromAuth;
}
