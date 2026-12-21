import type { DocFile, DocSaveResult, DocSummary } from "../../shared/docs.js";

// kestrel-api's documents routes. A 409 on save is an answer, not an error.

async function call<T>(url: string, init?: RequestInit, conflictOk = false): Promise<T> {
  const res = await fetch(url, { ...init, headers: init?.body ? { "Content-Type": "application/json" } : undefined });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok && !(conflictOk && res.status === 409)) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

const base = (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/docs`;

export const docsApi = {
  list: async (workspaceId: string) => (await call<{ docs: DocSummary[] }>(base(workspaceId))).docs,
  create: async (workspaceId: string, title: string) => (await call<{ doc: DocFile }>(base(workspaceId), { method: "POST", body: JSON.stringify({ title }) })).doc,
  read: async (workspaceId: string, path: string) => (await call<{ doc: DocFile }>(`${base(workspaceId)}/file?path=${encodeURIComponent(path)}`)).doc,
  async save(workspaceId: string, path: string, content: string, ifHash: string): Promise<DocSaveResult> {
    const data = await call<{ doc?: DocFile; conflict?: DocFile }>(`${base(workspaceId)}/file`, { method: "PUT", body: JSON.stringify({ path, content, ifHash }) }, true);
    return data.conflict ? { ok: false, conflict: data.conflict } : { ok: true, file: data.doc as DocFile };
  },
};
