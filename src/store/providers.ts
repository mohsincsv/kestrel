import { create } from "zustand";
import { toast } from "sonner";
import { MODEL_TIER_CONFIG } from "../../shared/agents.js";
import type { ModelTier, ProvidersView, ProviderView } from "../../shared/types.js";
import { api } from "../lib/api.js";
import { useModels } from "./models.js";

// The owner's connected accounts. Every provider route answers with the whole
// view. A change of connection or of the tiers an account serves also reloads the models view, whose tier cards offer
// the connected providers, and a newly connected account that took over tiers says so in a toast.

type PiCard = Extract<ProviderView, { kind: "pi" }>;

interface ProvidersState {
  view: ProvidersView | null;
  error: string | null;
  load(): Promise<void>;
  /** Runs a provider route and takes its answer as the new view. Rejects with the route's error. */
  apply(call: Promise<ProvidersView>): Promise<ProvidersView>;
}

const piCards = (view: ProvidersView | null): PiCard[] => (view?.providers ?? []).filter((p): p is PiCard => p.kind === "pi");
const signature = (view: ProvidersView | null) => piCards(view).map((p) => `${p.id}:${p.state.connected}:${p.usedBy.join("+")}`).join();
const RANKED: readonly ModelTier[] = ["frontier", "balanced", "economy"];

/** A catalog name without OpenRouter's vendor prefix: "Anthropic: Claude Opus 5.5" reads "Claude Opus 5.5". */
export const modelName = (name: string) => name.replace(/^[^:]+: /, "");

/** "Kestrel now uses ChatGPT for every tier: GPT-6.2 Astra (frontier), …" for the tiers an account took over. */
export function tookOverText(card: PiCard, tiers: readonly ModelTier[]): string {
  const ranked = RANKED.filter((t) => tiers.includes(t));
  const which = ranked.length === RANKED.length ? "every tier" : ranked.map((t) => MODEL_TIER_CONFIG[t].label).join(" and ");
  const models = ranked.map((t) => `${modelName(card.picks[t].name)} (${t})`).join(", ");
  return `Kestrel now uses ${card.name} for ${which}: ${models}. Change it in Settings → Models.`;
}

/** The tiers an account took over by connecting: it was not connected before, and now serves tiers it did not. */
export const tookOver = (before: PiCard | undefined, after: PiCard): ModelTier[] =>
  !before || before.state.connected || !after.state.connected ? [] : after.usedBy.filter((t) => !before.usedBy.includes(t));

export const useProviders = create<ProvidersState>((set, get) => {
  const take = (view: ProvidersView) => {
    const before = get().view;
    set({ view, error: null });
    if (signature(view) !== signature(before)) void useModels.getState().load();
    for (const card of piCards(view)) {
      const gained = tookOver(piCards(before).find((p) => p.id === card.id), card);
      if (gained.length) toast(tookOverText(card, gained));
    }
    return view;
  };
  return {
    view: null,
    error: null,
    load: () =>
      api.getProviders().then(
        (view) => void take(view),
        (err: Error) => set({ error: err.message }),
      ),
    apply: (call) => call.then(take),
  };
});

/** A sign-in is open somewhere, so the view should be polled until it settles. */
export const signingIn = (view: ProvidersView | null) => piCards(view).some((p) => p.login !== null && p.login.status !== "failed");

/** Nothing is connected for pi chats and every tier is still on the stock local model. */
export const onLocalModelOnly = (view: ProvidersView | null) =>
  view !== null && view.localTiers.length === RANKED.length && !piCards(view).some((p) => p.state.connected);
