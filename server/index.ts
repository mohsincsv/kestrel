import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";
import { loopbackGuard } from "./loopback-guard.js";
import { AttachmentError, resolveAttachments, saveAttachment } from "./attachments.js";
import { isModelImage, MAX_ATTACHMENT_BYTES } from "../shared/attachments.js";
import { AGENT_PERSONAS, getAgentPersona } from "../shared/agents.js";
import { proxyCollabUpgrades } from "./api/collab-proxy.js";
import { startDispatcher, dispatcherConfig } from "./api/dispatcher.js";
import { docsRouter } from "./api/docs-routes.js";
import { commsRouter } from "./api/routes.js";
import { getClaudeAuthStatus, launchClaudeAuthLogin } from "./claude-bridge.js";
import { leadName, readConfig, readRoster, writeConfig } from "./engine/crew.js";
import { ownerFallback, startOwnerLookup } from "./owner.js";
import { deleteWorkspace, getWorkspace, listWorkspaces, saveWorkspace } from "./store.js";
import {
  browseDirectory,
  buildWorkspaceTree,
  createWorkspaceRecord,
  pickNativeFolder,
  readWorkspaceFile,
  refreshWorkspaceMetadata,
  writeWorkspaceFile,
} from "./workspaces.js";

const HOST = "127.0.0.1";
const PORT = Number(process.env.KESTREL_PORT || 4177);

const BRIDGE_PORT = Number(process.env.KESTREL_BRIDGE_PORT || 4178);

// Chat routes live in kestrel-bridge. The proxy is mounted before
// the JSON parser, which would otherwise consume the request body before it can be forwarded.
const BRIDGE_PATHS = [/^\/api\/chats(\/|$)/, /^\/api\/workspaces\/[^/]+\/chats\/?$/, /^\/api\/workspaces\/[^/]+\/triggers(\/|$)/, /^\/api\/runs(\/|$)/, /^\/api\/tasks(\/|$)/, /^\/api\/models(\/|$)/, /^\/api\/providers(\/|$)/, /^\/api\/swarm\/monitor\/?$/];

BRIDGE_PATHS.push(/^\/api\/swarm(\/|$)/);

function proxyToBridge(req: Request, res: Response): void {
  const upstream = httpRequest(
    { host: "127.0.0.1", port: BRIDGE_PORT, method: req.method, path: req.originalUrl, headers: req.headers },
    (bridgeRes) => {
      res.writeHead(bridgeRes.statusCode ?? 502, bridgeRes.headers);
      bridgeRes.pipe(res);
    },
  );
  upstream.on("error", (err) => {
    if (res.headersSent) return void res.end();
    res.status(502).json({ error: `Kestrel bridge is not reachable on port ${BRIDGE_PORT}: ${err.message}` });
  });
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
}

const app = express();
app.use(loopbackGuard);
app.use((req, res, next) => (BRIDGE_PATHS.some((p) => p.test(req.path)) ? proxyToBridge(req, res) : next()));
app.use(express.json({ limit: "4mb" }));

startOwnerLookup();

app.get("/api/config", (_req: Request, res: Response) => {
  res.json({ config: readConfig(), leadName: leadName(), ownerName: readConfig().ownerName || ownerFallback() });
});

app.patch("/api/config", (req: Request, res: Response) => {
  const patch: Record<string, unknown> = {};
  for (const k of ["ownerName", "leadName", "kestrelOnly", "defaultEngine"] as const) {
    if (k in (req.body ?? {})) patch[k] = req.body[k];
  }
  if ("defaultEngine" in patch && patch.defaultEngine !== "pi" && patch.defaultEngine !== "claude-code") {
    return void res.status(400).json({ error: 'defaultEngine must be "pi" or "claude-code"' });
  }
  res.json({ config: writeConfig(patch) });
});

app.get("/api/crew", (_req: Request, res: Response) => {
  try {
    const roster = readRoster();
    res.json({ lead: { ...roster.lead, name: leadName() }, specialists: roster.specialists });
  } catch (err) {
    sendError(res, err, 500);
  }
});

function sendError(res: Response, err: unknown, fallbackStatus = 400): void {
  const message = err instanceof Error ? err.message : String(err);
  res.status(fallbackStatus).json({ error: message });
}

app.get("/api/health", (_req: Request, res: Response) => {
  res.json({ ok: true, host: HOST, port: PORT });
});

app.get("/api/auth/status", async (_req: Request, res: Response) => {
  try {
    const status = await getClaudeAuthStatus();
    res.json(status);
  } catch (err) {
    sendError(res, err, 500);
  }
});

app.post("/api/auth/login", (_req: Request, res: Response) => {
  try {
    res.json(launchClaudeAuthLogin());
  } catch (err) {
    sendError(res, err, 400);
  }
});

app.get("/api/agents", (_req: Request, res: Response) => {
  // The lead replaces the old built-in personas for direct chats.
  const lead = { ...getAgentPersona("claude"), name: leadName(), role: "Lead" };
  res.json({ agents: [lead, ...AGENT_PERSONAS.filter((a) => a.id !== "claude")] });
});

app.get("/api/fs/browse", (req: Request, res: Response) => {
  try {
    const qPath = typeof req.query.path === "string" ? req.query.path : undefined;
    res.json(browseDirectory(qPath));
  } catch (err) {
    sendError(res, err);
  }
});

app.post("/api/fs/pick-native", async (_req: Request, res: Response) => {
  try {
    const path = await pickNativeFolder();
    res.json({ path });
  } catch (err) {
    sendError(res, err);
  }
});

app.get("/api/workspaces", (_req: Request, res: Response) => {
  const items = listWorkspaces().map(refreshWorkspaceMetadata);
  res.json({ workspaces: items });
});

app.post("/api/workspaces", (req: Request, res: Response) => {
  try {
    const rawPath = String(req.body?.path ?? "").trim();
    if (!rawPath) throw new Error("Workspace folder path is required");
    const ws = saveWorkspace(createWorkspaceRecord(rawPath));
    res.status(201).json({ workspace: ws });
  } catch (err) {
    sendError(res, err);
  }
});

app.delete("/api/workspaces/:id", (req: Request, res: Response) => {
  const ok = deleteWorkspace(String(req.params.id));
  res.json({ ok });
});

app.get("/api/workspaces/:id/tree", (req: Request, res: Response) => {
  try {
    const ws = getWorkspace(String(req.params.id));
    if (!ws) return void res.status(404).json({ error: "Workspace not found" });
    const tree = buildWorkspaceTree(ws.path);
    res.json({ tree, workspace: refreshWorkspaceMetadata(ws) });
  } catch (err) {
    sendError(res, err);
  }
});

app.get("/api/workspaces/:id/file", (req: Request, res: Response) => {
  try {
    const ws = getWorkspace(String(req.params.id));
    if (!ws) return void res.status(404).json({ error: "Workspace not found" });
    const relPath = String(req.query.path ?? "").trim();
    if (!relPath) throw new Error("File path is required");
    res.json(readWorkspaceFile(ws.path, relPath));
  } catch (err) {
    sendError(res, err);
  }
});

app.put("/api/workspaces/:id/file", (req: Request, res: Response) => {
  try {
    const ws = getWorkspace(String(req.params.id));
    if (!ws) return void res.status(404).json({ error: "Workspace not found" });
    const relPath = String(req.body?.path ?? "").trim();
    const content = String(req.body?.content ?? "");
    if (!relPath) throw new Error("File path is required");
    res.json(writeWorkspaceFile(ws.path, relPath, content));
  } catch (err) {
    sendError(res, err);
  }
});

// A file attached in the composer, as the raw request body; `?name=` is its file name.
app.post("/api/workspaces/:id/attachments", express.raw({ type: () => true, limit: MAX_ATTACHMENT_BYTES }), (req: Request, res: Response) => {
  try {
    const ws = getWorkspace(String(req.params.id));
    if (!ws) return void res.status(404).json({ error: "Workspace not found" });
    if (!Buffer.isBuffer(req.body)) throw new AttachmentError("Send the file as the request body");
    res.status(201).json({ attachment: saveAttachment(ws.path, String(req.query.name ?? ""), req.body) });
  } catch (err) {
    res.status(err instanceof AttachmentError ? 400 : 500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// An attached image for its thumbnail. Only the four image types providers take are served, so an attached SVG or HTML
// file never runs as a page on Kestrel's origin.
app.get("/api/workspaces/:id/attachments/file", (req: Request, res: Response) => {
  try {
    const ws = getWorkspace(String(req.params.id));
    if (!ws) return void res.status(404).json({ error: "Workspace not found" });
    const [attachment] = resolveAttachments(ws.path, [String(req.query.path ?? "")]);
    if (!isModelImage(attachment)) return void res.status(415).json({ error: "Only PNG, JPEG, GIF and WebP attachments are shown" });
    res.set({ "Content-Type": attachment.mime, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600" });
    res.sendFile(join(ws.path, ...attachment.path.split("/")), { dotfiles: "allow" });
  } catch (err) {
    res.status(err instanceof AttachmentError ? 404 : 500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.use(commsRouter);
app.use(docsRouter);
startDispatcher(dispatcherConfig(BRIDGE_PORT));

const currentDir = dirname(fileURLToPath(import.meta.url));
const webDistDir = resolve(currentDir, "..", "dist", "web");
if (existsSync(join(webDistDir, "index.html"))) {
  app.use(express.static(webDistDir));
  app.get("/{*path}", (_req: Request, res: Response) => {
    res.sendFile(join(webDistDir, "index.html"));
  });
}

const server = app.listen(PORT, HOST, () => {
  console.log(`[kestrel] Loopback server listening on http://${HOST}:${PORT}`);
});
proxyCollabUpgrades(server, BRIDGE_PORT);
