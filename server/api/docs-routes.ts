import { type Request, type Response, Router } from "express";
import type { Workspace } from "../../shared/types.js";
import { createDoc, DocError, listDocs, readDoc, saveDoc } from "../docs.js";
import { getWorkspace } from "../store.js";

// The documents routes. The UI lists, opens, saves and creates documents here;
// live editing goes through the collaboration room on /collab instead.

export const docsRouter = Router();

/** Tests only: holds each save's answer, so the hub's disk message reaches the page before the save does. */
const SAVE_DELAY_MS = Number(process.env.KESTREL_DOC_SAVE_DELAY_MS || 0);

function workspaceOf(req: Request): Workspace {
  const ws = getWorkspace(String(req.params.id));
  if (!ws) throw new DocError(404, "Workspace not found");
  return ws;
}

function send(res: Response, fn: () => unknown): void {
  try {
    res.json(fn());
  } catch (err) {
    res.status(err instanceof DocError ? err.status : 500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}

docsRouter.get("/api/workspaces/:id/docs", (req, res) => send(res, () => ({ docs: listDocs(workspaceOf(req).path) })));

docsRouter.post("/api/workspaces/:id/docs", (req, res) =>
  send(res, () => ({ doc: createDoc(workspaceOf(req).path, String(req.body?.title ?? ""), String(req.body?.body ?? "")) })),
);

docsRouter.get("/api/workspaces/:id/docs/file", (req, res) => send(res, () => ({ doc: readDoc(workspaceOf(req).path, req.query.path) })));

/** `{ path, content, ifHash? }`: 200 `{ doc }`, or 409 `{ conflict }` with the file as it is on disk now. */
docsRouter.put("/api/workspaces/:id/docs/file", async (req, res) => {
  try {
    const ifHash = typeof req.body?.ifHash === "string" ? req.body.ifHash : undefined;
    const result = saveDoc(workspaceOf(req).path, req.body?.path, String(req.body?.content ?? ""), ifHash);
    if (SAVE_DELAY_MS) await new Promise((r) => setTimeout(r, SAVE_DELAY_MS));
    if (result.ok) res.json({ doc: result.file });
    else res.status(409).json({ conflict: result.conflict });
  } catch (err) {
    res.status(err instanceof DocError ? err.status : 500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});
