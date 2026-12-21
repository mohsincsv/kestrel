import { create } from "zustand";
import type { ModelsView, ModelTier, TierEdit, TierModelInfo } from "../../shared/types.js";
import { api } from "../lib/api.js";

// What each tier points at, shared by the composer's tier picker and Settings → Models.

interface ModelsState {
  view: ModelsView | null;
  error: string | null;
  load(): Promise<void>;
  save(tier: ModelTier, edit: TierEdit): Promise<void>;
}

let loading: Promise<void> | null = null;

export const useModels = create<ModelsState>((set) => ({
  view: null,
  error: null,
  load() {
    loading ??= api
      .getModels()
      .then((view) => set({ view, error: null }))
      .catch((err: Error) => set({ error: err.message }))
      .finally(() => (loading = null));
    return loading;
  },
  async save(tier, edit) {
    set({ view: await api.saveTier(tier, edit), error: null });
  },
}));

export const tierInfo = (view: ModelsView | null, tier: ModelTier): TierModelInfo | undefined => view?.tiers.find((t) => t.tier === tier);
