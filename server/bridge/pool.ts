import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { EffortLevel } from "../../shared/types.js";
import { KESTREL_HOME } from "../engine/crew.js";
import { kestrelExtensions } from "./extensions/index.js";
import { SessionHost } from "./host.js";
import type { KernelManager } from "./kernel-manager.js";
import { KINDS, type SessionRecord, toolsFor } from "./kinds.js";
import { type Models, sessionModel } from "./models.js";
import { PiManager } from "./pi-manager.js";
import { resumeInfo } from "./projections.js";

const IDLE_MS = 10 * 60_000;

export class PiManagerPool {
  private readonly creating = new Map<string, Promise<PiManager>>();
  private readonly live = new Map<string, PiManager>();
  private readonly sweeper: NodeJS.Timeout;
  /** Set once the bridge starts shutting down: no session opens and no update starts a turn after that. */
  private closing = false;

  constructor(
    private readonly models: Models,
    private readonly kernels: KernelManager,
  ) {
    this.sweeper = setInterval(() => this.evictIdle(), 60_000);
    this.sweeper.unref();
  }

  /** The manager for a session, created (or resumed from `record.sessionFile`) on first use. */
  get(record: SessionRecord, effort: EffortLevel): Promise<PiManager> {
    if (this.closing) return Promise.reject(new Error("Kestrel's bridge is shutting down."));
    const ready = this.live.get(record.id);
    if (ready) return Promise.resolve(ready);
    let pending = this.creating.get(record.id);
    if (!pending) {
      pending = this.create(record, effort)
        .then((m) => {
          this.live.set(record.id, m);
          return m;
        })
        .finally(() => this.creating.delete(record.id));
      this.creating.set(record.id, pending);
    }
    return pending;
  }

  peek(id: string): PiManager | undefined {
    return this.live.get(id);
  }

  /** Delivers one agent-update line to any session, resuming it from its projection when it is not live. False when no such session exists. */
  async notify(id: string, line: string): Promise<boolean> {
    if (this.closing) return false;
    let manager = this.live.get(id);
    if (!manager) {
      const info = resumeInfo(id);
      if (!info) return false;
      manager = await this.get(info.record, info.effort);
    }
    manager.notify(line);
    return true;
  }

  /** After models.json changed: every open session, and every one still opening, moves to its tier's new model. */
  async syncModels(): Promise<void> {
    const sync = (m: PiManager) => m.syncModel().catch((err) => console.error(`[bridge] ${m.record.id} kept its old model`, err));
    await Promise.all([...[...this.live.values()].map(sync), ...[...this.creating.values()].map((p) => p.then(sync, () => {}))]);
  }

  runningIds(): string[] {
    return [...this.live.values()].filter((m) => m.running).map((m) => m.record.id);
  }

  /** Resolves once the session's Python kernel, if it had one, has exited. */
  dispose(id: string, reason?: string): Promise<void> {
    this.live.get(id)?.dispose(reason);
    this.live.delete(id);
    return this.kernels.dispose(id);
  }

  /** Shutdown: closes every session (waiters on their turns get `reason`) and waits for every kernel to exit. */
  async disposeAll(reason?: string): Promise<void> {
    this.closing = true;
    clearInterval(this.sweeper);
    const sessions = [...this.live.keys()].map((id) => this.dispose(id, reason));
    await Promise.all([...sessions, this.kernels.disposeAll()]);
  }

  private evictIdle(): void {
    const cutoff = Date.now() - IDLE_MS;
    for (const m of this.live.values()) {
      if (!m.running && m.lastActivity < cutoff) void this.dispose(m.record.id);
    }
  }

  private async create(record: SessionRecord, effort: EffortLevel): Promise<PiManager> {
    const spec = KINDS[record.kind];
    if (!spec.prompt) throw new Error(`Session kind "${record.kind}" is not built yet`);
    const tools = toolsFor(record);
    const agentDir = join(KESTREL_HOME, "pi");
    const sessionDir = join(KESTREL_HOME, "sessions", record.workspaceId);
    mkdirSync(sessionDir, { recursive: true });

    spec.projections.ensure(record, effort);
    const host = new SessionHost({ ...record }, this.models, spec.projections, this, this.kernels);
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 2 } });
    const systemPrompt = spec.prompt(record);
    const resourceLoader = new DefaultResourceLoader({
      cwd: record.cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => systemPrompt,
      appendSystemPromptOverride: () => [],
      extensionFactories: kestrelExtensions(host, tools, spec.hooks),
    });
    await resourceLoader.reload();

    const sessionManager =
      record.sessionFile && existsSync(record.sessionFile) ? SessionManager.open(record.sessionFile, sessionDir) : SessionManager.create(record.cwd, sessionDir);
    const { session } = await createAgentSession({
      cwd: record.cwd,
      agentDir,
      model: sessionModel(this.models, record),
      thinkingLevel: effort,
      modelRuntime: this.models.runtime,
      settingsManager,
      resourceLoader,
      sessionManager,
      tools,
    });
    await session.bindExtensions({ onError: (e) => console.error(`[bridge] extension error in ${record.id}`, e) });
    const active = session.getActiveToolNames();
    const missing = tools.filter((t) => !active.includes(t));
    const extra = active.filter((t) => !tools.includes(t));
    if (missing.length || extra.length) {
      session.dispose();
      throw new Error(`pi enabled a different set of tools for ${record.id}${missing.length ? `, without ${missing.join(", ")}` : ""}${extra.length ? `, and also ${extra.join(", ")}` : ""}`);
    }
    host.record.sessionFile = session.sessionFile;
    return new PiManager(host, session, effort);
  }
}
