import { open } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort } from "node:worker_threads";

// The check pool's thread: imports a trigger's check.js, builds ctx, calls
// check(event, ctx) and answers with the result and the state the check left. The pool owns the timeout.

const READ_LIMIT = 64 * 1024;

function context(job, logs) {
  const { apiUrl, agentId, workspace } = job;
  async function get(path, query = {}) {
    const url = new URL(`${apiUrl}/api${path.startsWith("/") ? path : `/${path}`}`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`GET ${path} answered ${res.status}`);
    return res.json();
  }
  return {
    event: job.event,
    agent: { id: agentId },
    workspace,
    options: {},
    now: new Date(job.now),
    state: job.state,
    stats: job.stats,
    api: { get },
    unanswered: async (minutes = 15) => (await get("/triggers/unanswered", { workspaceId: workspace.id, minutes })).events,
    mentioned: (event = job.event) =>
      (event?.mentions ?? []).map((m) => String(m?.id ?? m).toLowerCase()).includes(agentId) || new RegExp(`(^|\\W)@?${agentId}\\b`, "i").test(event?.body ?? ""),
    async readFile(path) {
      const target = resolve(workspace.path, path);
      const rel = relative(workspace.path, target);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("readFile is limited to the workspace");
      const handle = await open(target, "r");
      try {
        const buf = Buffer.alloc(READ_LIMIT);
        const { bytesRead } = await handle.read(buf, 0, READ_LIMIT, 0);
        return buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        await handle.close();
      }
    },
    log: (...args) => logs.push(args.map(String).join(" ").slice(0, 500)),
  };
}

function plainJson(value, what) {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch (err) {
    throw new Error(`${what} must be plain JSON (no BigInt or cycles): ${err.message}`);
  }
}

parentPort.on("message", async (job) => {
  const logs = [];
  try {
    const mod = await import(`${pathToFileURL(job.file).href}?v=${encodeURIComponent(job.version)}`);
    if (typeof mod.check !== "function") throw new Error("check.js must export async function check(event, ctx)");
    const ctx = context(job, logs);
    const result = await mod.check(job.event, ctx);
    parentPort.postMessage({ id: job.id, result: plainJson(result, "check's result"), state: plainJson(ctx.state ?? {}, "ctx.state"), logs });
  } catch (err) {
    parentPort.postMessage({ id: job.id, error: String(err?.stack ?? err).slice(0, 1000), logs });
  }
});
