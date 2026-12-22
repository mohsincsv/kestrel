import { CLAUDE_CODE } from "../../shared/swarm.js";
import { resolveClaudeBinary } from "../claude-binary.js";
import { processTag } from "../guardian.js";
import { listedPrice, type Models, namedModel, offersModel } from "../bridge/models.js";
import { SwarmService } from "./index.js";
import { type ModelClient, ModelCallError } from "./model-cascade.js";
import type { PiManagerPool } from "../bridge/pool.js";
import { AgentWorker } from "./agent-worker.js";
import { CACHE_WRITE_RATE, ClaudeCodeClient } from "./claude-code-client.js";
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

/** The highest list price of a Claude model for a request of `inputTokens`, from the catalogue every provider's prices come from. */
function claudeRates(models: Models, model: string, inputTokens: number): { input: number; output: number } | null {
  const known = models.runtime.getModel("anthropic", model);
  if (!known) return null;
  const rates = [known.cost, ...(known.cost.tiers ?? []).filter((t) => inputTokens > t.inputTokensAbove)];
  return { input: Math.max(...rates.map((r) => r.input)), output: Math.max(...rates.map((r) => r.output)) };
}

/** The cascade's model client: any connected provider (sign-in, API key, local server) through the bridge, and the Claude subscription through Claude Code. */
export function bridgeModelClient(models: Models, claude: ClaudeCodeClient): ModelClient {
  return {
    async complete(tier, req) {
      if (req.model?.provider === CLAUDE_CODE) return claude.complete(req.model.model, req);
      const model = req.model ? namedModel(models, req.model) : models.forTier(tier);
      const reply = await untilAborted(
        models.runtime.completeSimple(
          model,
          { ...(req.system ? { systemPrompt: req.system } : {}), messages: [{ role: "user", content: req.prompt, timestamp: Date.now() }] },
          { signal: req.signal, maxTokens: Math.min(req.maxTokens, model.maxTokens || Infinity) },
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
  const claude = new ClaudeCodeClient({ binary: resolveClaudeBinary, rates: (model, inputTokens) => claudeRates(models, model, inputTokens), processTag: processTag("service", "swarm-claude") });
  return new SwarmService({
    home,
    modelClient: bridgeModelClient(models, claude),
    worker: (cascade) => new PatchWorker(cascade),
    agentWorker: (cascade) => new AgentWorker({ cascade, pool, home }),
    synthesizer: (cascade) => new PatchSynthesizer(cascade),
    auditor: (cascade) => new PatchAuditor(cascade),
    processTag: processTag("service", "swarm-verify"),
    tiers: () => models.file().tiers,
    offers: (ref) => (ref.provider === CLAUDE_CODE ? claude.offers(ref.model) : offersModel(models, ref)),
    refreshClaude: () => claude.refresh(),
    listed: (on, inputTokens) => {
      if (typeof on === "string") return listedPrice(models.forTier(on), inputTokens);
      if (on.provider !== CLAUDE_CODE) return listedPrice(namedModel(models, on), inputTokens);
      const rate = claudeRates(models, on.model, inputTokens);
      if (!rate) throw new Error(`no Claude model is called ${on.model}`);
      return { inputPerMTok: rate.input * CACHE_WRITE_RATE, outputPerMTok: rate.output };
    },
  });
}
