// Runs a command inside the strongest OS jail the machine offers. On macOS the profile denies everything and allows only what the
// command needs: the system libraries, the toolchain that runs it, its own directory and a scratch directory to write. It cuts the
// network and signalling of any other process, and the command runs under resource limits.
// This file is also run directly (`node jail-cli.ts --root <dir> -- <command>`) by trusted verifier scripts, so it uses only
// erasable TypeScript and imports nothing from the repo.
import { type SpawnSyncOptionsWithStringEncoding, spawn, spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type JailKind = "sandbox-exec" | "bwrap" | "none";

/** The ceilings a jailed command runs under. macOS refuses to set a memory rlimit, so memory and disk are polled by the supervisor. */
export interface JailLimits {
  cpuSeconds: number;
  /** The largest file the command can write. */
  fileMb: number;
  openFiles: number;
  /** Processes it may add on top of what the user already runs: macOS counts the whole user against RLIMIT_NPROC. */
  extraProcesses: number;
  /** Resident memory of the command and everything it started. */
  memoryMb: number;
  /** What it may leave in its scratch directory. */
  diskMb: number;
}

export const DEFAULT_LIMITS: JailLimits = { cpuSeconds: 300, fileMb: 64, openFiles: 512, extraProcesses: 128, memoryMb: 1024, diskMb: 256 };

export interface JailRequest {
  /** The command's directory: it can read and run files here, and write here unless `scratch` names another directory. */
  root: string;
  /** The only place the command may write, and its HOME and TMPDIR. Defaults to `root`. */
  scratch?: string;
  /** Where the command starts, when that is not `scratch`. */
  cwd?: string;
  /** Directories the command may neither read nor write. */
  deny: string[];
  /** The directories of the toolchain that runs the command. Defaults to the running Node and `python3`. */
  allowRead?: string[];
  /** Whether the command may start other processes. A single-process job leaves this off, so nothing it starts can outlive it or escape its cost accounting. */
  processes?: boolean;
  limits?: Partial<JailLimits>;
  /** A file outside the jail for the supervisor to write the command's CPU report to (macOS only). */
  report?: string;
  argv: string[];
}

/** What a trusted script hands the wrapper: the deny list and toolchain, as JSON so no path can break a delimiter. */
export interface JailSpec {
  deny: string[];
  allowRead: string[];
  /** The jail the engine already detected, so a rung does not probe for one again. */
  kind?: JailKind;
  /** The argv[0] the guardian knows, so a command a crash orphaned can be found and stopped. */
  tag?: string;
}

let detected: JailKind | undefined;

/** Finds a working jail by trying it, so a sandbox that is installed but refused here counts as none. Cached. */
export function detectJail(): JailKind {
  if (detected) return detected;
  const works = (cmd: string, args: string[]) => {
    try {
      return spawnSync(cmd, args, { stdio: "ignore", timeout: 5000 }).status === 0;
    } catch {
      return false;
    }
  };
  if (process.platform === "darwin" && works("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"])) detected = "sandbox-exec";
  else if (process.platform === "linux" && works("bwrap", ["--ro-bind", "/", "/", "--unshare-net", "true"])) detected = "bwrap";
  else detected = "none";
  return detected;
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const sbplString = (p: string) => `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

const ownerHome = (): string | null => {
  try {
    const home = real(userInfo().homedir);
    return home && home !== sep ? home : null;
  } catch {
    return null;
  }
};

const inside = (child: string, parent: string) => child === parent || child.startsWith(parent + sep);

let toolchain: string[] | undefined;
/**
 * The directories the interpreters need to start: the prefix of the running Node and of `python3`, found at run time. A prefix that
 * is the owner's home or contains it (a node at `~/bin/node` gives `~`) is refused, because allowing it would open the whole home.
 * Cached.
 */
export function toolchainDirs(): string[] {
  if (toolchain) return toolchain;
  const dirs = new Set<string>([dirname(dirname(real(process.execPath)))]);
  try {
    const py = spawnSync("python3", ["-c", "import os,sys\nfor p in (sys.prefix, sys.base_prefix, sys.exec_prefix): print(os.path.realpath(p))"], { encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH ?? "" } });
    if (py.status === 0) for (const line of py.stdout.split("\n")) if (line.startsWith(sep)) dirs.add(line);
  } catch {
    // no python3 on this machine
  }
  toolchain = withoutHome([...dirs]);
  return toolchain;
}

/** `dirs` without the root, the owner's home and any directory that contains the home, which would open the whole home to the command. */
function withoutHome(dirs: string[]): string[] {
  const home = ownerHome();
  return dirs.filter((d) => d !== sep && (!home || !inside(home, d)));
}

/** `path` and every link it passes through on the way to the real file, because the sandbox checks each one. */
const linkChain = (path: string): string[] => {
  const out = [path];
  try {
    for (let p = path, i = 0; i < 16; i++) {
      const next = join(dirname(p), readlinkSync(p));
      out.push(next);
      p = next;
    }
  } catch {
    // reached a file that is not a link
  }
  return [...out, real(path)];
};

const ancestors = (path: string): string[] => {
  const out: string[] = [];
  for (let p = dirname(path); p !== dirname(p); p = dirname(p)) out.push(p);
  return out;
};

/** The absolute path `cmd` runs as, found on `PATH` the way `execvp` would. */
function resolveCommand(cmd: string, pathVar = process.env.PATH ?? ""): string {
  if (isAbsolute(cmd) || cmd.includes("/")) return cmd;
  for (const dir of pathVar.split(":")) {
    const full = join(dir || ".", cmd);
    try {
      if (lstatSync(full).isFile() || lstatSync(full).isSymbolicLink()) return full;
    } catch {
      // not in this directory
    }
  }
  return cmd;
}

/** What the system gives a command to start: libraries, the dyld cache, the usual tools. Everything else on the disk stays unreadable. */
const SYSTEM_READ = ["/usr/lib", "/usr/share", "/System/Library", "/System/Volumes/Preboot/Cryptexes", "/private/var/db/dyld", "/bin", "/usr/bin", "/usr/sbin", "/sbin", "/usr/libexec", "/Library/Apple/System", "/private/etc/localtime", "/private/var/db/timezone"];
/**
 * The only system programs a command may start. The rest of /bin and /usr/bin is readable but not runnable: `launchctl` talks to
 * launchd, `osascript` and `ioreg` reach system services and `codesign` would let a command sign a program of its own, and the
 * sandbox cannot stop a program that is allowed to run from using the inherited launchd connection. Nothing in the root or scratch
 * directory may be run either, so a copy of one of them cannot be started from there.
 */
const SYSTEM_EXEC = [..."sh bash cat cp mv rm ls mkdir rmdir ln chmod sleep echo kill pwd test [ expr date dd".split(" ").map((n) => `/bin/${n}`), ..."env head tail wc sort uniq tr cut sed awk grep egrep fgrep find xargs printf touch tee diff cmp dirname basename uname id whoami true false tar gzip gunzip zcat bzip2 bunzip2 unzip zip seq stat readlink realpath mktemp nl od base64 shasum md5 rev paste join comm fold expand tac".split(" ").map((n) => `/usr/bin/${n}`)];
const DEVICES_READ = ["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/dtracehelper"];
const DEVICES_WRITE = ["/dev/null", "/dev/dtracehelper"];
/** Links the sandbox checks on the way to a real path. Their metadata is harmless and path resolution needs it. */
const SYMLINKS = ["/var", "/etc", "/tmp", "/System/Cryptexes/OS", "/System/Volumes/Data", "/private/var/select/sh"];
const LOOKUPS = ["com.apple.system.opendirectoryd.libinfo", "com.apple.logd", "com.apple.system.logger", "com.apple.system.notification_center"];
const SYSCTLS = ["hw.ncpu", "hw.activecpu", "hw.logicalcpu", "hw.logicalcpu_max", "hw.physicalcpu", "hw.physicalcpu_max", "hw.pagesize", "hw.pagesize32", "hw.pagesize_compat", "hw.memsize", "hw.cachelinesize", "hw.l1dcachesize", "hw.l2cachesize", "hw.targettype", "hw.machine", "hw.model", "hw.cputype", "hw.cpusubtype", "hw.byteorder", "hw.ephemeral_storage", "kern.osrelease", "kern.ostype", "kern.osversion", "kern.version", "kern.argmax", "kern.maxfilesperproc", "kern.maxfiles", "kern.osproductversion", "kern.usrstack64", "kern.boottime", "kern.osvariant_status", "kern.iossupportversion", "kern.bootargs", "security.mac.lockdown_mode_state", "vm.loadavg", "user.cs_path"];

/**
 * The macOS sandbox profile. It denies everything, then allows what a command needs to run: exec of the system tools, the toolchain
 * and its own directory, and reading file contents on those same paths only. Metadata, which path resolution needs, is allowed on
 * the directories above them and nowhere else. Writes go to `scratch` and a few harmless devices. A command that may not start
 * processes also gets no fork. Signals reach only the command's own sandbox.
 */
export function sandboxProfile(req: JailRequest): string {
  const root = real(req.root);
  const scratch = real(req.scratch ?? req.root);
  const toolchain = withoutHome((req.allowRead ?? toolchainDirs()).map(real));
  const deny = req.deny.filter((d) => existsSync(d)).map(real);
  const sub = (dirs: string[]) => dirs.map((d) => `(subpath ${sbplString(d)})`).join(" ");
  const lit = (paths: string[]) => paths.map((d) => `(literal ${sbplString(d)})`).join(" ");
  const readable = [...new Set([root, scratch, ...toolchain])];
  const exe = isAbsolute(req.argv[0]) ? [...new Set(linkChain(req.argv[0]))] : [];
  const above = new Set(["/", ...SYMLINKS, ...exe, ...[...readable, ...SYSTEM_READ, ...exe].flatMap(ancestors)]);
  return [
    "(version 1)",
    "(deny default)",
    ...(req.processes ? ["(allow process-fork)"] : []),
    `(allow process-exec* ${sub(toolchain)} ${lit([...SYSTEM_EXEC, ...exe])})`,
    `(allow file-read* ${sub([...SYSTEM_READ, ...readable])} ${lit(["/", ...DEVICES_READ, ...exe])})`,
    `(allow file-read-metadata ${lit([...above])})`,
    `(allow file-write* ${sub([scratch])} ${lit(DEVICES_WRITE)})`,
    `(allow file-ioctl (literal "/dev/dtracehelper"))`,
    `(allow sysctl-read ${SYSCTLS.map((n) => `(sysctl-name ${sbplString(n)})`).join(" ")} (sysctl-name-prefix "hw.optional."))`,
    "(allow system-info)",
    `(allow mach-lookup ${LOOKUPS.map((n) => `(global-name ${sbplString(n)})`).join(" ")})`,
    "(allow signal (target same-sandbox))",
    ...(deny.length ? [`(deny file* ${sub(deny)})`] : []),
    "",
  ].join("\n");
}

/**
 * Runs outside the jail and starts it. It applies the rlimits (the hard limit too, so the command cannot raise them), then watches
 * the command: macOS has no memory rlimit, so every 100 ms it adds up the resident memory of the command and everything under it, and
 * the size of the scratch directory, and kills the lot when either passes its cap. The process ceiling goes on the command alone,
 * because it counts everything the user runs: the supervisor starts helpers all the time, and unrelated work would kill it.
 * Arguments: file blocks, cpu seconds, open files, extra processes, memory MB, disk MB, scratch dir, report file or "", then the command.
 */
const SUPERVISOR = `PATH=/usr/bin:/bin:/usr/sbin:/sbin
me=$(id -u)
ulimit -c 0 && ulimit -f "$1" && ulimit -t "$2" && ulimit -n "$3" || exit 70
extra=$4 mem=$(($5 * 1024)) disk=$(($6 * 1024)) scratch=$7 report=$8
shift 8
run() {
  ulimit -u $(( $(ps -U $me -o pid= | wc -l) + $extra )) || exit 70
  if [ -n "$report" ]; then exec /usr/bin/time -l -o "$report" "$@"; else exec "$@"; fi
}
run "$@" <&0 &
child=$!
while kill -0 $child 2>/dev/null; do
  sleep 0.1
  set -- $(ps -U $me -o pid=,ppid=,rss= | awk -v r=$child '{p[$1]=$2;m[$1]=$3} END{for(i in p){for(x=i;x&&x!=r&&x!=1;x=p[x]);if(x==r){s+=m[i];l=l" "i}}print s+0 l}')
  used=$1; shift
  if [ "$used" -gt "$mem" ]; then echo "kestrel-jail: memory limit exceeded" >&2; kill -9 "$@" 2>/dev/null; wait $child 2>/dev/null; exit 137; fi
  if [ "$(du -sk "$scratch" | cut -f1)" -gt "$disk" ]; then echo "kestrel-jail: scratch disk limit exceeded" >&2; kill -9 "$@" 2>/dev/null; wait $child 2>/dev/null; exit 137; fi
done
wait $child`;

/** The argv that runs `req.argv` under `kind` and the supervisor. For `none` it is the command itself. */
export function jailCommand(kind: JailKind, req: JailRequest): { cmd: string; args: string[] } {
  if (kind === "none") return { cmd: req.argv[0], args: req.argv.slice(1) };
  const argv = [resolveCommand(req.argv[0]), ...req.argv.slice(1)];
  const root = real(req.root);
  const scratch = real(req.scratch ?? req.root);
  let jail: string[];
  if (kind === "sandbox-exec") jail = ["/usr/bin/sandbox-exec", "-p", sandboxProfile({ ...req, argv }), ...argv];
  else {
    const home = ownerHome();
    const deny = req.deny.filter((d) => existsSync(d)).map(real);
    const keep = withoutHome((req.allowRead ?? toolchainDirs()).map(real)).filter((d) => home && inside(d, home));
    const hideHome = home ? ["--tmpfs", home, ...keep.flatMap((d) => ["--ro-bind", d, d])] : [];
    const hide = deny.flatMap((d) => ["--tmpfs", d]);
    const mounts = root === scratch ? ["--bind", root, root] : ["--ro-bind", root, root, "--bind", scratch, scratch];
    jail = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", ...hideHome, ...mounts, ...hide, "--unshare-net", "--unshare-pid", "--unshare-ipc", "--new-session", "--die-with-parent", "--chdir", req.cwd ?? scratch, "--", ...argv];
  }
  const l = { ...DEFAULT_LIMITS, ...req.limits };
  const numbers = [l.fileMb * 1024, Math.ceil(l.cpuSeconds), l.openFiles, l.extraProcesses, l.memoryMb, l.diskMb].map(String);
  return { cmd: "/bin/sh", args: ["-c", SUPERVISOR, "kestrel-jail", ...numbers, scratch, req.report ?? "", ...jail] };
}

const CHILD_ENV = ["PATH", "LANG", "LC_ALL", "TZ"];

/** The environment of the jailed command: no secrets and none of the verifier's paths, HOME and TMPDIR inside its scratch directory. */
export function jailedEnv(scratch: string, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of CHILD_ENV) if (source[name] !== undefined) env[name] = source[name]!;
  return { ...env, HOME: scratch, TMPDIR: join(scratch, ".tmp"), NODE_NO_WARNINGS: "1" };
}

/**
 * Removes a tree, including directories a command made read-only. It never follows a link and never changes a mode by path: each
 * directory is opened without following links, and its mode is changed through that open handle. A tree that still cannot go is
 * reported on stderr and never thrown.
 */
export function removeTree(path: string): void {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;
  const openDir = (dir: string): number => {
    try {
      return openSync(dir, flags);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EACCES") throw err;
      // A directory with no permissions cannot be opened to change it, so this is the one place a mode is changed by path. Node's lchmod
      // opens for writing, which a directory refuses. The command that made the directory is dead by now, so nothing can swap it.
      if (!lstatSync(dir).isDirectory()) throw err;
      chmodSync(dir, 0o700);
      return openSync(dir, flags);
    }
  };
  const walk = (dir: string): void => {
    const st = lstatSync(dir);
    if (!st.isDirectory()) return void unlinkSync(dir);
    const fd = openDir(dir);
    try {
      const opened = fstatSync(fd);
      if (opened.ino !== st.ino || opened.dev !== st.dev) throw new Error(`${dir} changed while it was being removed`);
      fchmodSync(fd, 0o700);
      for (const name of readdirSync(dir)) walk(join(dir, name));
    } finally {
      closeSync(fd);
    }
    rmdirSync(dir);
  };
  try {
    walk(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[swarm] could not remove ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The prefix of a temp directory this process makes for `kind` work. The pid in the name is how a later engine tells a leftover from a live one. */
export const workPrefix = (kind: "exec" | "verify" | "jail"): string => `kestrel-${kind}-${process.pid}-`;

/**
 * Removes the temp directories that a dead process left behind: ones named by `workPrefix` whose pid no longer runs and that this
 * user owns. Returns how many it removed.
 */
export function sweepStaleWork(base = tmpdir()): number {
  let removed = 0;
  const uid = process.getuid?.();
  for (const name of readdirSync(base)) {
    const m = /^kestrel-(?:exec|verify|jail)-(\d+)-/.exec(name);
    if (!m) continue;
    try {
      process.kill(Number(m[1]), 0);
      continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") continue;
    }
    const path = join(base, name);
    try {
      const st = lstatSync(path);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
    } catch {
      continue;
    }
    removeTree(path);
    removed++;
  }
  return removed;
}

export interface JailedRun {
  /** The command's directory. It can read and run what is in it and cannot change it. Each call gets its own fresh scratch directory to write in. */
  root: string;
  argv: string[];
  /** Text written to the command's stdin. The command gets nothing else from the verifier. */
  input?: string;
  timeoutMs: number;
  /** Extra directories to hide, on top of the deny list the engine passed in `KESTREL_JAIL_SPEC`. */
  deny?: string[];
  /** Let the command start other processes. Off by default: a verifier that measures cost must not let work leave the process it measures. */
  processes?: boolean;
  limits?: Partial<JailLimits>;
}

/** What the CPU spent on the command, read by the supervisor from the kernel and not reported by the command. macOS only. */
export interface CpuUse {
  userMs: number;
  sysMs: number;
  /** Retired instructions and CPU cycles of the command, which vary far less from run to run than wall time. */
  instructions: number;
  cycles: number;
}

export interface JailedResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Wall time of the whole command, measured here by the trusted caller and not by the command. */
  ms: number;
  cpu?: CpuUse;
}

function parseCpu(report: string): CpuUse | undefined {
  const times = /([\d.]+)\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys/.exec(report);
  const instructions = /(\d+)\s+instructions retired/.exec(report);
  const cycles = /(\d+)\s+cycles elapsed/.exec(report);
  if (!times || !instructions || !cycles) return undefined;
  return { userMs: Number(times[2]) * 1000, sysMs: Number(times[3]) * 1000, instructions: Number(instructions[1]), cycles: Number(cycles[1]) };
}

/**
 * For a trusted verifier that is already running: runs one command in the jail, feeds it `input` on stdin and returns what it
 * wrote, how long it took and what CPU it used. This is how a rung runs candidate code. The verifier decides pass or fail and
 * measures cost from this result, never from anything the command says about itself. The command sees its directory read-only and a
 * fresh scratch directory, and whatever it left running is killed when it returns.
 */
export function runJailed(run: JailedRun): JailedResult {
  const spec = readSpec();
  const root = real(run.root);
  const work = mkdtempSync(join(tmpdir(), workPrefix("jail")));
  const scratch = join(work, "scratch");
  mkdirSync(join(scratch, ".tmp"), { recursive: true, mode: 0o700 });
  const report = join(work, "cpu.txt");
  try {
    const limits = { cpuSeconds: Math.ceil(run.timeoutMs / 1000) + 1, ...run.limits };
    const { cmd, args } = jailCommand(spec.kind ?? detectJail(), { root, scratch, deny: [...spec.deny, ...(run.deny ?? [])], allowRead: spec.allowRead, processes: run.processes, limits, ...(process.platform === "darwin" ? { report } : {}), argv: run.argv });
    const started = performance.now();
    // spawnSync accepts `detached` although its typings omit it. It makes the supervisor a group leader, so the whole group can be killed.
    const options: SpawnSyncOptionsWithStringEncoding = { cwd: scratch, env: jailedEnv(scratch), input: run.input ?? "", encoding: "utf8", timeout: run.timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, ...(spec.tag ? { argv0: spec.tag } : {}), ...{ detached: true } };
    const r = spawnSync(cmd, args, options);
    const ms = performance.now() - started;
    if (r.pid) {
      try {
        process.kill(-r.pid, "SIGKILL");
      } catch {
        // nothing left in the group
      }
    }
    const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    const cpu = existsSync(report) ? parseCpu(readFileSync(report, "utf8")) : undefined;
    return { status: r.status, signal: r.signal, stdout: r.stdout ?? "", stderr: `${r.stderr ?? ""}${r.error && !timedOut ? String(r.error.message) : ""}`, timedOut, ms, ...(cpu ? { cpu } : {}) };
  } finally {
    removeTree(work);
  }
}

function readSpec(): JailSpec {
  try {
    const raw = JSON.parse(process.env.KESTREL_JAIL_SPEC ?? "{}") as Partial<JailSpec>;
    return {
      kind: raw.kind === "sandbox-exec" || raw.kind === "bwrap" || raw.kind === "none" ? raw.kind : undefined,
      deny: Array.isArray(raw.deny) ? raw.deny.filter((d) => typeof d === "string") : [],
      allowRead: Array.isArray(raw.allowRead) ? raw.allowRead.filter((d) => typeof d === "string") : toolchainDirs(),
      ...(typeof raw.tag === "string" ? { tag: raw.tag } : {}),
    };
  } catch {
    throw new Error("KESTREL_JAIL_SPEC is not valid JSON");
  }
}

function main(): void {
  const argv = process.argv.slice(2);
  let root = process.cwd();
  const spec = readSpec();
  let i = 0;
  for (; i < argv.length && argv[i] !== "--"; i++) {
    if (argv[i] === "--root") root = argv[++i];
    else if (argv[i] === "--deny") spec.deny.push(argv[++i]);
    else throw new Error(`unknown option ${argv[i]}`);
  }
  const command = argv.slice(i + 1);
  if (!command.length) throw new Error("usage: jail-cli.ts [--root dir] [--deny dir]... -- command [args]");
  root = real(root);
  mkdirSync(join(root, ".tmp"), { recursive: true, mode: 0o700 });
  const { cmd, args } = jailCommand(spec.kind ?? detectJail(), { root, deny: spec.deny, allowRead: spec.allowRead, processes: true, argv: command });
  const child = spawn(cmd, args, { stdio: "inherit", cwd: root, env: jailedEnv(root), ...(spec.tag ? { argv0: spec.tag } : {}) });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
  child.on("error", (err) => {
    console.error(`jail: could not start ${cmd}: ${err.message}`);
    process.exit(127);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === real(process.argv[1])) main();
