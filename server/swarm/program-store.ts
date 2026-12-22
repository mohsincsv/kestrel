import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ArtifactRef, FrontierState, ProgramSpec, RunDetail, SwarmEvent } from "../../shared/swarm.js";
import { artifactPathProblem, foldCollision } from "./paths.js";
import { parseProgramSpec, slugify } from "./spec.js";

/** A directory's files by relative path. The one currency the merge, tabu and gate code trade in. */
export type FileMap = Map<string, Buffer>;

export class InvalidTreeError extends Error {}

/** A state file exists but cannot be read as what it should be. Callers stop instead of starting over from nothing. */
export class CorruptStateError extends Error {
  constructor(
    readonly file: string,
    cause: unknown,
  ) {
    super(`${file} is unreadable (${cause instanceof Error ? cause.message : String(cause)}); fix or remove it`);
  }
}

export const MAX_ARTIFACT_FILES = 2000;
export const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;
const ARTIFACT_ID = /^[0-9a-f]{64}$/;
export const isArtifactId = (s: string) => ARTIFACT_ID.test(s);
const PROGRAM_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RUN_ID = /^run-[0-9a-f]{8}$/;
export const isProgramId = (s: unknown): s is string => typeof s === "string" && PROGRAM_ID.test(s);
export const isRunId = (s: unknown): s is string => typeof s === "string" && RUN_ID.test(s);

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** Artifacts keep the one permission bit that matters to a program: whether a file is executable. */
const modes = new WeakMap<Buffer, 0o644 | 0o755>();
export const modeOf = (data: Buffer): 0o644 | 0o755 => modes.get(data) ?? 0o644;
export function withMode(data: Buffer, mode: number): Buffer {
  modes.set(data, mode & 0o111 ? 0o755 : 0o644);
  return data;
}
export const sameFile = (a: Buffer, b: Buffer): boolean => modeOf(a) === modeOf(b) && a.equals(b);

/** A file's identity: its content digest plus its executable bit. */
export const hashContent = (data: Buffer): string => `${sha(data)}${modeOf(data) === 0o755 ? "x" : ""}`;

/** sha256 over each file's path, content digest and mode, in path order. */
export function hashFiles(files: FileMap): string {
  const h = createHash("sha256");
  for (const path of [...files.keys()].sort()) h.update(`${path}\0${hashContent(files.get(path)!)}\n`);
  return h.digest("hex");
}

/** Throws unless every path can be written into an execroot and no two of them are the same file on a case-insensitive disk. */
export function assertStorable(files: FileMap): void {
  for (const path of files.keys()) {
    const problem = artifactPathProblem(path);
    if (problem) throw new InvalidTreeError(`bad artifact path ${JSON.stringify(path)}: ${problem}`);
  }
  const clash = foldCollision(files.keys());
  if (clash) throw new InvalidTreeError(`${JSON.stringify(clash[0])} and ${JSON.stringify(clash[1])} are the same file once case and Unicode form are ignored`);
}

export function refOf(id: string, files: FileMap): ArtifactRef {
  let bytes = 0;
  for (const data of files.values()) bytes += data.length;
  return { id, fileCount: files.size, bytes };
}

function readRegularFile(path: string, rel: string, spent: number): Buffer {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") throw new InvalidTreeError(`${rel} is a symlink`);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new InvalidTreeError(`${rel} is not a regular file`);
    if (spent + st.size > MAX_ARTIFACT_BYTES) throw new InvalidTreeError(`the tree is larger than ${MAX_ARTIFACT_FILES} files or ${MAX_ARTIFACT_BYTES} bytes`);
    const data = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, data, got, st.size - got, got);
      if (n === 0) break;
      got += n;
    }
    return withMode(got === st.size ? data : data.subarray(0, got), st.mode);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads a directory into a FileMap. Symlinks and anything past the size limits are refused. `skip` names top-level entries to
 * leave out. Files are opened without following a final symlink, and each directory's real path is checked before and after it is
 * read, so a link swapped in by a process still running in the tree is refused instead of followed.
 */
export function readTree(root: string, skip: ReadonlySet<string> = new Set()): FileMap {
  const files: FileMap = new Map();
  const realRoot = realpathSync(root);
  let bytes = 0;
  const walk = (dir: string, prefix: string) => {
    const expected = prefix ? join(realRoot, prefix) : realRoot;
    const stayed = () => {
      if (realpathSync(dir) !== expected) throw new InvalidTreeError(`${prefix || "."} changed while it was being read`);
    };
    stayed();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!prefix && skip.has(entry.name)) continue;
      if (entry.isSymbolicLink()) throw new InvalidTreeError(`${rel} is a symlink`);
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else if (entry.isFile()) {
        if (files.size + 1 > MAX_ARTIFACT_FILES) throw new InvalidTreeError(`the tree is larger than ${MAX_ARTIFACT_FILES} files or ${MAX_ARTIFACT_BYTES} bytes`);
        const data = readRegularFile(join(dir, entry.name), rel, bytes);
        bytes += data.length;
        files.set(rel, data);
      } else throw new InvalidTreeError(`${rel} is not a regular file`);
    }
    stayed();
  };
  walk(root, "");
  return files;
}

/** What a folder holds: every path with its content, a link by where it points. A folder that is missing and an empty one are the same. */
function treeDigest(root: string): string {
  const h = createHash("sha256");
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, `${prefix}${entry.name}/`);
      else h.update(`${prefix}${entry.name}\0${entry.isSymbolicLink() ? `link ${resolve(dir, readlinkSync(path))}` : entry.isFile() ? hashContent(readFileSync(path)) : "special"}\n`);
    }
  };
  if (existsSync(root)) walk(root, "");
  return h.digest("hex");
}

export function writeTree(root: string, files: FileMap): void {
  for (const [rel, data] of files) {
    const target = join(root, rel);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, data);
    chmodSync(target, modeOf(data));
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/** The parsed file, or null when it does not exist. Any other failure is a CorruptStateError, never a silent null. */
export function readJson<T>(file: string): T | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CorruptStateError(file, err);
  }
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new CorruptStateError(file, err);
  }
}

/** A JSONL file's lines that parse, oldest first. A cut or garbled line is skipped and reported once, not thrown, and `onSkipped` is told how many. */
export function readJsonLines<T>(file: string, accept: (v: unknown) => v is T, onSkipped?: (count: number) => void): T[] {
  if (!existsSync(file)) return [];
  const out: T[] = [];
  let bad = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const v = JSON.parse(line) as unknown;
      if (accept(v)) out.push(v);
      else bad++;
    } catch {
      bad++;
    }
  }
  if (bad) {
    console.error(`[swarm] skipped ${bad} unreadable line(s) in ${file}`);
    onSkipped?.(bad);
  }
  return out;
}

/** Ends a last line that a crash left cut off, so the next appended entry is not glued to it. */
export function ensureLineEnd(file: string): void {
  if (!existsSync(file)) return;
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const last = Buffer.alloc(1);
    if (size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) appendFileSync(file, "\n");
  } finally {
    closeSync(fd);
  }
}

export function appendJsonLine(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

export interface ProgramPaths {
  dir: string;
  specFile: string;
  seed: string;
  verifier: string;
  holdout: string;
  state: string;
  artifacts: string;
}

export interface ProgramMeta {
  id: string;
  createdAt: number;
  seed: ArtifactRef;
}

/** Everything a program keeps on disk, under `<root>/<programId>/`. */
export class ProgramStore {
  private refs = new Map<string, ArtifactRef>();
  private tidied = new Set<string>();

  constructor(readonly root: string) {}

  paths(id: string): ProgramPaths {
    if (!isProgramId(id)) throw new Error(`${JSON.stringify(id)} is not a program id`);
    const dir = join(this.root, id);
    const state = join(dir, "state");
    return { dir, specFile: join(dir, "program.json"), seed: join(dir, "seed"), verifier: join(dir, "verifier"), holdout: join(dir, "holdout"), state, artifacts: join(state, "artifacts") };
  }

  has(id: string): boolean {
    return isProgramId(id) && existsSync(join(this.paths(id).state, "meta.json"));
  }

  ids(): string[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root).filter((id) => this.has(id));
  }

  meta(id: string): ProgramMeta {
    const meta = readJson<ProgramMeta>(join(this.paths(id).state, "meta.json"));
    if (!meta) throw new Error(`No program ${id}`);
    return meta;
  }

  spec(id: string): ProgramSpec {
    return parseProgramSpec(readJson(this.paths(id).specFile));
  }

  /** The newest program made from a folder with exactly these files, so running the same folder again carries on from its frontier. */
  findSame(source: string): string | null {
    const wanted = JSON.stringify(readJson(join(source, "program.json")));
    const same = this.ids().filter((id) => {
      const { dir, specFile } = this.paths(id);
      try {
        return JSON.stringify(readJson(specFile)) === wanted && ["seed", "verifier", "holdout"].every((part) => treeDigest(join(source, part)) === treeDigest(join(dir, part)));
      } catch (err) {
        console.error(`[swarm] program ${id} could not be compared: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    });
    return same.sort((a, b) => this.meta(b).createdAt - this.meta(a).createdAt)[0] ?? null;
  }

  /** Copies a program folder (program.json, seed/, verifier/, optional holdout/) into the store. */
  create(source: string, now: number): { meta: ProgramMeta; spec: ProgramSpec } {
    const specRaw = readJson(join(source, "program.json"));
    if (!specRaw) throw new InvalidTreeError("the folder has no readable program.json");
    const spec = parseProgramSpec(specRaw);
    for (const need of ["seed", "verifier"]) if (!existsSync(join(source, need)) || !lstatSync(join(source, need)).isDirectory()) throw new InvalidTreeError(`the folder has no ${need}/ directory`);
    const seedFiles = readTree(join(source, "seed"));
    assertStorable(seedFiles);
    let id = slugify(spec.name);
    for (let n = 2; this.has(id) || existsSync(this.paths(id).dir); n++) id = `${slugify(spec.name)}-${n}`;
    const p = this.paths(id);
    mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    try {
      cpSync(join(source, "seed"), p.seed, { recursive: true });
      cpSync(join(source, "verifier"), p.verifier, { recursive: true });
      if (existsSync(join(source, "holdout"))) cpSync(join(source, "holdout"), p.holdout, { recursive: true });
      else mkdirSync(p.holdout);
      writeJsonAtomic(p.specFile, specRaw);
      mkdirSync(p.artifacts, { recursive: true, mode: 0o700 });
      const seed = this.putFiles(id, seedFiles);
      const meta: ProgramMeta = { id, createdAt: now, seed };
      writeJsonAtomic(join(p.state, "meta.json"), meta);
      return { meta, spec };
    } catch (err) {
      rmSync(p.dir, { recursive: true, force: true });
      throw err;
    }
  }

  /** Stores files as a content-addressed artifact. Storing the same files again is a no-op. */
  putFiles(id: string, files: FileMap): ArtifactRef {
    assertStorable(files);
    const artifactId = hashFiles(files);
    const dest = join(this.paths(id).artifacts, artifactId);
    if (!existsSync(dest)) {
      const tmp = join(this.paths(id).artifacts, `.tmp-${randomBytes(4).toString("hex")}`);
      mkdirSync(tmp, { recursive: true, mode: 0o700 });
      writeTree(tmp, files);
      try {
        renameSync(tmp, dest);
      } catch (err) {
        rmSync(tmp, { recursive: true, force: true });
        if (!existsSync(dest)) throw err;
      }
    }
    const ref = refOf(artifactId, files);
    this.refs.set(`${id}/${artifactId}`, ref);
    return ref;
  }

  hasArtifact(id: string, artifactId: string): boolean {
    return isArtifactId(artifactId) && existsSync(join(this.paths(id).artifacts, artifactId));
  }

  files(id: string, artifactId: string): FileMap {
    if (!this.hasArtifact(id, artifactId)) throw new Error(`No artifact ${artifactId} in program ${id}`);
    return readTree(join(this.paths(id).artifacts, artifactId));
  }

  ref(id: string, artifactId: string): ArtifactRef {
    return this.refs.get(`${id}/${artifactId}`) ?? refOf(artifactId, this.files(id, artifactId));
  }

  materialize(id: string, artifactId: string, dest: string): void {
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    writeTree(dest, this.files(id, artifactId));
  }

  readFrontier(id: string): FrontierState | null {
    return readJson<FrontierState>(join(this.paths(id).state, "frontier.json"));
  }

  writeFrontier(id: string, state: FrontierState): void {
    writeJsonAtomic(join(this.paths(id).state, "frontier.json"), state);
  }

  private runFile = (id: string, runId: string, ext: "json" | "jsonl") => {
    if (!isRunId(runId)) throw new Error(`${JSON.stringify(runId)} is not a run id`);
    return join(this.paths(id).state, "runs", `${runId}.${ext}`);
  };

  writeRun(id: string, run: RunDetail): void {
    writeJsonAtomic(this.runFile(id, run.id, "json"), run);
  }

  readRun(id: string, runId: string): RunDetail | null {
    return isRunId(runId) ? readJson<RunDetail>(this.runFile(id, runId, "json")) : null;
  }

  runIds(id: string): string[] {
    const dir = join(this.paths(id).state, "runs");
    return existsSync(dir) ? readdirSync(dir).flatMap((f) => (/^run-[0-9a-f]{8}\.json$/.test(f) ? [f.slice(0, -5)] : [])) : [];
  }

  appendEvent(id: string, event: SwarmEvent): void {
    const file = this.runFile(id, event.runId, "jsonl");
    if (!this.tidied.has(file)) {
      this.tidied.add(file);
      ensureLineEnd(file);
    }
    appendJsonLine(file, event);
  }

  /** Events with `seq` above `after`, oldest first. */
  readEvents(id: string, runId: string, after = 0): SwarmEvent[] {
    const isEvent = (v: unknown): v is SwarmEvent => typeof v === "object" && v !== null && typeof (v as SwarmEvent).seq === "number" && typeof (v as SwarmEvent).type === "string";
    return readJsonLines(this.runFile(id, runId, "jsonl"), isEvent).filter((e) => e.seq > after);
  }
}
