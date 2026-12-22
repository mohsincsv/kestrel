import { processTag } from "../guardian.js";
import { listedPrice, type Models, namedModel, offersModel } from "../bridge/models.js";
import { SwarmService } from "./index.js";
import { type ModelClient, ModelCallError } from "./model-cascade.js";
import type { PiManagerPool } from "../bridge/pool.js";
import { AgentWorker } from "./agent-worker.js";
import { PatchAuditor, PatchSynthesizer, PatchWorker } from "./workers.js";

/** Rejects as soon as `signal` aborts, whether or not the provider call notices. The ledger charges such a call in full. */
function untilAborted<T>(call: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return call;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new ModelCallError("the call was aborted"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    call.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** The cascade's model client on the bridge's tiers, so any connected provider (sign-in, API key, local server) works. */
export function bridgeModelClient(models: Models): ModelClient {
  return {
    async complete(tier, req) {
      const model = req.model ? namedModel(models, req.model) : models.forTier(tier);
      const reply = await untilAborted(
        models.runtime.completeSimple(
          model,
          { ...(req.system ? { systemPrompt: req.system } : {}), messages: [{ role: "user", content: req.prompt, timestamp: Date.now() }] },
          { signal: req.signal, maxTokens: req.maxTokens },
        ),
        req.signal,
      );
      const usage = { inputTokens: reply.usage.input + reply.usage.cacheRead + reply.usage.cacheWrite, outputTokens: reply.usage.output, costUsd: reply.usage.cost.total };
      if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new ModelCallError(reply.errorMessage || `the model stopped (${reply.stopReason})`, usage);
      return { text: reply.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join(""), ...usage, model: model.id };
    },
  };
}

const API_URL = (process.env.KESTREL_API_URL || `http://127.0.0.1:${process.env.KESTREL_PORT || 4177}`).replace(/\/+$/, "");

/** Posts one line to a workspace's #general through kestrel-api, as the lead, without waking anyone. */
export async function postFeedNote(workspaceId: string, body: string): Promise<void> {
  const res = await fetch(`${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/feed-notes`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ body }),
  });
  if (!res.ok) throw new Error(`kestrel-api answered ${res.status}: ${((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText}`);
}

/** The swarm service on the bridge's models: patch workers and synthesis through the cascade, agent workers on the session pool, any connected provider. */
export function createSwarmService(models: Models, home: string, pool: PiManagerPool): SwarmService {
  return new SwarmService({
    home,
    modelClient: bridgeModelClient(models),
    worker: (cascade) => new PatchWorker(cascade),
    agentWorker: (cascade) => new AgentWorker({ cascade, pool, home }),
    synthesizer: (cascade) => new PatchSynthesizer(cascade),
    auditor: (cascade) => new PatchAuditor(cascade),
    processTag: processTag("service", "swarm-verify"),
    tiers: () => models.file().tiers,
    offers: (ref) => offersModel(models, ref),
    listed: (on, inputTokens) => listedPrice(typeof on === "string" ? models.forTier(on) : namedModel(models, on), inputTokens),
  });
}
