// Path rules shared by artifacts, execroots and the protected-path check. It imports nothing, so every swarm module can use it.

/** Where a sandboxed command's TMPDIR lives. It is not part of the candidate, so snapshots leave it out. */
export const SCRATCH_DIR = ".tmp";

/**
 * The form two paths are compared in. APFS and most Windows volumes ignore case and treat canonically equivalent Unicode as the
 * same name, so `Tests/guard.txt` and `tests/guard.txt` are one file there and must be one key here.
 */
export const foldKey = (path: string): string => path.normalize("NFD").toLowerCase().normalize("NFC");

/** Longest artifact path and longest part of one. A worker chooses these names and later workers' prompts quote them, so they stay too short to carry a message. */
export const MAX_PATH_LENGTH = 160;
export const MAX_PART_LENGTH = 64;
const PART = /^[\p{L}\p{N}._@+-]+$/u;

/** Why `rel` cannot be an artifact path, or null when it can. */
export function artifactPathProblem(rel: unknown): string | null {
  if (typeof rel !== "string" || !rel || rel.includes("\0")) return "empty or invalid path";
  if (rel.length > MAX_PATH_LENGTH) return `path longer than ${MAX_PATH_LENGTH} characters refused`;
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.includes("\\")) return `absolute path refused: ${rel}`;
  if (rel.split("/").some((p) => p === ".." || p === "" || p === ".")) return `path with .., . or empty parts refused: ${rel}`;
  if (rel.split("/").some((p) => p.length > MAX_PART_LENGTH || !PART.test(p))) return `a path may hold only letters, digits and . _ @ + - in parts up to ${MAX_PART_LENGTH} characters: ${JSON.stringify(rel.slice(0, 80))}`;
  if (rel.split("/")[0] === SCRATCH_DIR) return `${SCRATCH_DIR}/ is the sandbox's scratch space`;
  return null;
}

/** The first two paths that name the same file once case and Unicode form are ignored, or null. */
export function foldCollision(paths: Iterable<string>): [string, string] | null {
  const seen = new Map<string, string>();
  for (const p of paths) {
    const key = foldKey(p);
    const other = seen.get(key);
    if (other !== undefined && other !== p) return [other, p];
    seen.set(key, p);
  }
  return null;
}

/** True when `path` is one of `protectedPaths` or inside one, ignoring case and Unicode form. */
export function isProtectedPath(path: string, protectedPaths: readonly string[]): boolean {
  const key = foldKey(path);
  return protectedPaths.some((p) => {
    const prot = foldKey(p);
    return key === prot || key.startsWith(`${prot}/`);
  });
}
