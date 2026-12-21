import { create } from "zustand";
import type { DocSummary } from "../../shared/docs.js";
import { docsApi } from "../lib/docs-api.js";

// The workspace's documents for the sidebar and the tab titles.

interface DocsState {
  /** Documents per workspace, newest first. */
  docs: Record<string, DocSummary[]>;
  /** Titles typed into an open document before its save lands, by path. */
  liveTitles: Record<string, string>;
  refresh(workspaceId: string): Promise<void>;
  create(workspaceId: string, title?: string): Promise<string>;
  setLiveTitle(path: string, title: string): void;
}

export const useDocs = create<DocsState>((set, get) => ({
  docs: {},
  liveTitles: {},
  async refresh(workspaceId) {
    const docs = await docsApi.list(workspaceId);
    const prev = get().docs[workspaceId];
    if (JSON.stringify(prev) !== JSON.stringify(docs)) set({ docs: { ...get().docs, [workspaceId]: docs } });
  },
  async create(workspaceId, title = "Untitled") {
    const doc = await docsApi.create(workspaceId, title);
    await get().refresh(workspaceId);
    return doc.path;
  },
  setLiveTitle(path, title) {
    if (get().liveTitles[path] !== title) set({ liveTitles: { ...get().liveTitles, [path]: title } });
  },
}));

/** The title to show for a document: what is being typed, else the listed title, else the file name. */
export function useDocTitle(workspaceId: string | null, path: string): string {
  return useDocs((s) => s.liveTitles[path] ?? (workspaceId ? s.docs[workspaceId]?.find((d) => d.path === path)?.title : undefined) ?? path.split("/").pop() ?? path);
}
