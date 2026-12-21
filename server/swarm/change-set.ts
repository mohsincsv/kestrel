import { createHash } from "node:crypto";
import { isProtectedPath } from "./paths.js";
import { type FileMap, hashContent, sameFile } from "./program-store.js";

/** What a trajectory changed: new content by path, or null for a deleted file. */
export type ChangeSet = Map<string, Buffer | null>;

export function diffTrees(base: FileMap, next: FileMap): ChangeSet {
  const changes: ChangeSet = new Map();
  for (const [path, data] of next) {
    const before = base.get(path);
    if (!before || !sameFile(before, data)) changes.set(path, data);
  }
  for (const path of base.keys()) if (!next.has(path)) changes.set(path, null);
  return changes;
}

export function applyChanges(base: FileMap, changes: ChangeSet): FileMap {
  const out = new Map(base);
  for (const [path, data] of changes) {
    if (data === null) out.delete(path);
    else out.set(path, data);
  }
  return out;
}

/** A change set's identity: sorted paths with the digest of what each became. Two parents give the same answer for the same edits. */
export function fingerprint(changes: ChangeSet): string {
  const h = createHash("sha256");
  for (const path of [...changes.keys()].sort()) h.update(`${path}\0${changes.get(path) === null ? "deleted" : hashContent(changes.get(path)!)}\n`);
  return h.digest("hex");
}

export const changedPaths = (changes: ChangeSet): string[] => [...changes.keys()].sort();

/** True when `path` is one of `protectedPaths` or inside one, ignoring case and Unicode form (a case-insensitive disk would not). */
export const isProtected = isProtectedPath;

export interface MergeResult {
  files: FileMap;
  /** Paths both sides changed in different ways. Empty when the merge is clean. */
  conflicts: string[];
}

/** A three-way merge at file granularity: a path takes the side that changed it, and conflicts when both changed it differently. */
export function merge3(base: FileMap, ours: FileMap, theirs: FileMap): MergeResult {
  const files: FileMap = new Map();
  const conflicts: string[] = [];
  const same = (a?: Buffer, b?: Buffer) => (a === undefined || b === undefined ? a === b : sameFile(a, b));
  for (const path of new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])) {
    const b = base.get(path);
    const o = ours.get(path);
    const t = theirs.get(path);
    let pick: Buffer | undefined;
    if (same(o, t)) pick = o;
    else if (same(b, o)) pick = t;
    else if (same(b, t)) pick = o;
    else {
      conflicts.push(path);
      continue;
    }
    if (pick) files.set(path, pick);
  }
  return { files, conflicts: conflicts.sort() };
}
