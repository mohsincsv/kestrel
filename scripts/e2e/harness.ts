// Shared end-to-end harness: a throwaway KESTREL_HOME, the fake model, kestrel-bridge and kestrel-api on
// test ports, an SSE tap, and PASS/FAIL bookkeeping. Every child process is killed on exit, failures included.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { StreamEvent } from "../../shared/types.js";
import type { OpenAiMessage } from "./fake-llm-rules.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

export const PORTS = {
  api: Number(process.env.E2E_API_PORT || 4187),
  bridge: Number(process.env.E2E_BRIDGE_PORT || 4188),
  fake: Number(process.env.FAKE_LLM_PORT || 8099),
};

const children = new Map<string, { proc: ChildProcess; log: string[] }>();
let failures = 0;
let home = "";

export function check(name: string, ok: boolean, detail?: unknown): boolean {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail !== undefined ? `  ${JSON.stringify(detail).slice(0, 600)}` : ""}`);
  return ok;
}

function killAll(signal: NodeJS.Signals): void {
  for (const { proc } of children.values()) {
    if (proc.exitCode === null && proc.pid) {
      try {
        process.kill(-proc.pid, signal);
      } catch {
        // already gone
      }
    }
  }
}

process.on("exit", () => {
  killAll("SIGKILL");
  if (home && !process.env.E2E_KEEP_HOME) rmSync(home, { recursive: true, force: true });
});
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(130));
process.on("uncaughtException", (err) => {
  console.log(`FAIL harness error  ${err.stack ?? err}`);
  dumpLogs();
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  console.log(`FAIL harness error  ${err instanceof Error ? err.stack : String(err)}`);
  dumpLogs();
  process.exit(1);
});

function dumpLogs(): void {
  for (const [name, { log }] of children) {
    if (log.length) console.log(`--- ${name} (last lines)\n${log.join("").split("\n").slice(-25).join("\n")}`);
  }
}

/** Everything the stack's processes have printed so far, for checks that a secret never reaches a log. */
export function childLogs(): string {
  return [...children.values()].map(({ log }) => log.join("")).join("\n");
}

export async function finish(): Promise<never> {
  if (failures) dumpLogs();
  await stopAll();
  console.log(failures ? `${failures} check(s) failed` : "all checks passed");
  process.exit(failures ? 1 : 0);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function portOpen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    sock.once("connect", () => {
      sock.destroy();
      done(true);
    });
    sock.once("error", () => done(false));
  });
}

async function waitForPort(port: number, open: boolean, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if ((await portOpen(port)) === open) return;
    await sleep(100);
  }
  throw new Error(`port ${port} did not ${open ? "open" : "close"} within ${timeoutMs} ms`);
}

function startChild(name: string, script: string, env: Record<string, string>): void {
  const proc = spawn(TSX, [join(ROOT, script)], { cwd: ROOT, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const log: string[] = [];
  proc.stdout?.on("data", (d: Buffer) => log.push(d.toString()));
  proc.stderr?.on("data", (d: Buffer) => log.push(d.toString()));
  children.set(name, { proc, log });
}

async function stopChild(name: string): Promise<void> {
  const child = children.get(name);
  if (!child) return;
  const { proc } = child;
  if (proc.exitCode === null && proc.pid) {
    const exited = new Promise((r) => proc.once("exit", r));
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      // already gone
    }
    await Promise.race([exited, sleep(3000)]);
    if (proc.exitCode === null) {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
  children.delete(name);
}

async function stopAll(): Promise<void> {
  for (const name of [...children.keys()]) await stopChild(name);
  for (const port of Object.values(PORTS)) await waitForPort(port, false, 5000).catch(() => {});
}

export interface FakeLogEntry {
  rule: string;
  model?: string;
  system: string;
  tools: string[];
  /** The tools as the request declared them (OpenAI `{ type, function: { name, description, parameters } }`). */
  toolSpecs: Array<{ function?: { name?: string; description?: string; parameters?: unknown } }>;
  /** Every user message's text, oldest first, without Kestrel's hidden workspace context. */
  userTexts: string[];
  contextTexts: string[];
  messages: OpenAiMessage[];
}

export interface Stack {
  api: string;
  home: string;
  restartBridge(): Promise<void>;
  restartApi(): Promise<void>;
  /** Every request the fake model has received, oldest first. */
  fakeRequests(): FakeLogEntry[];
}

const FAKE_MODEL = {
  id: "fake-model",
  name: "Fake model",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 4096,
};

/** A second model on the fake provider, with a price, for tests that need two to choose from. */
export const SECOND_MODEL = { ...FAKE_MODEL, id: "fake/second", name: "Second model", cost: { input: 0.4, output: 1.6, cacheRead: 0, cacheWrite: 0.5 } };

export async function startStack(opts: { secondModel?: boolean } = {}): Promise<Stack> {
  for (const [role, port] of Object.entries(PORTS)) {
    if (await portOpen(port)) throw new Error(`port ${port} (${role}) is already in use; stop whatever holds it first`);
  }
  home = mkdtempSync(join(tmpdir(), "kestrel-e2e-"));
  const fakeLog = join(home, "fake-llm.jsonl");
  const modelsFile = join(home, "models.test.json");
  const tier = { provider: "fake", model: FAKE_MODEL.id };
  writeFileSync(
    modelsFile,
    JSON.stringify({
      tiers: { economy: tier, balanced: tier, frontier: tier },
      providers: { fake: { baseUrl: `http://127.0.0.1:${PORTS.fake}/v1`, api: "openai-completions", apiKey: "none", models: opts.secondModel ? [FAKE_MODEL, SECOND_MODEL] : [FAKE_MODEL] } },
    }),
  );
  writeFileSync(join(home, "config.json"), JSON.stringify({ ownerName: "Tester", leadName: null, kestrelOnly: true }));

  const env = {
    KESTREL_HOME: home,
    KESTREL_MODELS_FILE: modelsFile,
    KESTREL_PORT: String(PORTS.api),
    KESTREL_BRIDGE_PORT: String(PORTS.bridge),
    FAKE_LLM_PORT: String(PORTS.fake),
    FAKE_LLM_LOG: fakeLog,
  };
  startChild("fake-llm", "scripts/e2e/fake-llm.ts", env);
  startChild("bridge", "server/bridge/main.ts", env);
  startChild("api", "server/index.ts", env);
  await Promise.all([waitForPort(PORTS.fake, true), waitForPort(PORTS.bridge, true), waitForPort(PORTS.api, true)]);

  return {
    api: `http://127.0.0.1:${PORTS.api}`,
    home,
    async restartBridge() {
      await stopChild("bridge");
      await waitForPort(PORTS.bridge, false);
      startChild("bridge", "server/bridge/main.ts", env);
      await waitForPort(PORTS.bridge, true);
    },
    async restartApi() {
      await stopChild("api");
      await waitForPort(PORTS.api, false);
      startChild("api", "server/index.ts", env);
      await waitForPort(PORTS.api, true);
    },
    fakeRequests() {
      if (!existsSync(fakeLog)) return [];
      return readFileSync(fakeLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as FakeLogEntry);
    },
  };
}

export async function http<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(url, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

export interface StreamTap {
  events: StreamEvent[];
  /** Resolves with the next event (after the previous `next` match) that satisfies `pred`. */
  next<E extends StreamEvent>(pred: (e: StreamEvent) => e is E, timeoutMs?: number): Promise<E>;
  next(pred: (e: StreamEvent) => boolean, timeoutMs?: number): Promise<StreamEvent>;
  /** Index just past the last `next` match. */
  cursor(): number;
  close(): void;
}

/** Opens an SSE stream and records every `data:` event. Resolves once the response headers arrive. */
export async function openStream(url: string): Promise<StreamTap> {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: "text/event-stream" } });
  if (!res.ok || !res.body) throw new Error(`stream ${url} failed: ${res.status}`);
  const events: StreamEvent[] = [];
  const waiters = new Set<() => void>();
  let at = 0;
  void (async () => {
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split("\n")) if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)) as StreamEvent);
          for (const w of waiters) w();
        }
      }
    } catch {
      // closed
    }
  })();
  return {
    events,
    cursor: () => at,
    next(pred: (e: StreamEvent) => boolean, timeoutMs = 20_000): Promise<any> {
      return new Promise((done, fail) => {
        const scan = () => {
          for (let i = at; i < events.length; i++) {
            if (pred(events[i])) {
              at = i + 1;
              waiters.delete(scan);
              clearTimeout(timer);
              done(events[i]);
              return;
            }
          }
        };
        const timer = setTimeout(() => {
          waiters.delete(scan);
          fail(new Error(`timed out waiting for a stream event; saw ${events.slice(at).map((e) => e.type).join(",") || "nothing"}`));
        }, timeoutMs);
        waiters.add(scan);
        scan();
      });
    },
    close: () => ctrl.abort(),
  };
}

export function makeWorkspace(files: Record<string, string>): string {
  const dir = join(home, "workspace");
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

/**
 * The global playwright-core and a headless Chromium, for the browser halves of the UI checks (playwright is not a
 * dependency; the owner's machine has it globally). A string says why there is no browser. Its API is untyped here.
 */
export async function loadPlaywright(): Promise<{ chromium: any; executablePath?: string } | string> {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    "playwright-core",
    "playwright",
    "/opt/homebrew/lib/node_modules/playwright/node_modules/playwright-core/index.mjs",
    "/usr/local/lib/node_modules/playwright/node_modules/playwright-core/index.mjs",
  ].filter((c): c is string => Boolean(c));
  let pw: any = null;
  for (const spec of candidates) {
    pw = await import(spec).catch(() => null);
    if (pw?.chromium) break;
  }
  if (!pw?.chromium) return "playwright-core not found (set PLAYWRIGHT_CORE to its index.mjs)";
  if (process.env.CHROMIUM_PATH) return { chromium: pw.chromium, executablePath: process.env.CHROMIUM_PATH };
  const cache = join(homedir(), "Library", "Caches", "ms-playwright");
  const shells = existsSync(cache) ? readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse() : [];
  for (const dir of shells) {
    for (const sub of ["chrome-headless-shell-mac-arm64", "chrome-headless-shell-mac-x64", "chrome-headless-shell-linux64"]) {
      const exe = join(cache, dir, sub, "chrome-headless-shell");
      if (existsSync(exe)) return { chromium: pw.chromium, executablePath: exe };
    }
  }
  return { chromium: pw.chromium };
}
