import { type Request, type Response, Router } from "express";
import type { SwarmEvent } from "../../shared/swarm.js";
import { listExamples } from "./examples.js";
import { BadRequestError, ConflictError, NotFoundError, type SwarmService } from "./index.js";

function fail(res: Response, err: unknown): void {
  const status = err instanceof NotFoundError ? 404 : err instanceof ConflictError ? 409 : err instanceof BadRequestError ? 400 : 500;
  res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
}

const handler = (fn: (req: Request, res: Response) => unknown | Promise<unknown>) => async (req: Request, res: Response) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (!res.headersSent) fail(res, err);
  }
};

/**
 * The swarm API, mounted by the bridge at /api/swarm. It claims only the paths below, so a sibling route such as
 * /api/swarm/monitor falls through to whoever mounted it.
 */
export function swarmRouter(swarm: SwarmService): Router {
  const router = Router();

  router.get("/programs", handler((_req, res) => res.json({ programs: swarm.programs() })));

  router.get("/examples", handler((_req, res) => res.json({ examples: listExamples() })));

  router.post("/programs", handler((req, res) => res.status(201).json({ program: swarm.createProgram(req.body?.path, { reuse: req.body?.reuse === true }) })));

  router.get("/programs/:id", handler((req, res) => res.json({ program: swarm.program(String(req.params.id)) })));

  router.post("/programs/:id/runs", handler(async (req, res) => {
    const workspaceId = req.body?.workspaceId;
    if (workspaceId !== undefined && typeof workspaceId !== "string") throw new BadRequestError("workspaceId must be a workspace id");
    await swarm.refreshModels();
    res.status(202).json({ run: swarm.startRun(String(req.params.id), req.body?.settings, workspaceId ? { workspaceId } : undefined) });
  }));

  router.get("/programs/:id/artifacts/:artifactId", handler((req, res) => res.json(swarm.artifact(String(req.params.id), String(req.params.artifactId)))));

  router.get("/runs", handler((req, res) => {
    const programId = req.query.programId;
    if (programId !== undefined && typeof programId !== "string") throw new BadRequestError("programId must be one program id");
    res.json({ runs: swarm.runs(programId) });
  }));

  router.get("/runs/:id", handler((req, res) => res.json({ run: swarm.run(String(req.params.id)) })));

  router.get("/runs/:id/report", handler((req, res) => res.json({ report: swarm.report(String(req.params.id)) })));

  router.post("/runs/:id/stop", handler(async (req, res) => res.json({ run: await swarm.stopRun(String(req.params.id)) })));

  /** Server-sent events with replay: everything after `Last-Event-ID` (or `?after=`), then live. Ends when the run stops. */
  router.get("/runs/:id/events", handler((req, res) => {
    const runId = String(req.params.id);
    const after = Number(req.get("last-event-id") ?? req.query.after ?? 0) || 0;
    const replay = swarm.events(runId, after);
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
    res.write(": connected\n\n");
    let last = after;
    const send = (e: SwarmEvent) => {
      if (e.seq <= last) return;
      last = e.seq;
      res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
      if (e.type === "run-stopped") res.end();
    };
    const buffered: SwarmEvent[] = [];
    let replaying = true;
    const unsubscribe = swarm.subscribe(runId, (e) => (replaying ? buffered.push(e) : send(e)));
    for (const e of replay) send(e);
    for (const e of buffered) send(e);
    replaying = false;
    if (res.writableEnded) return unsubscribe();
    const keepAlive = setInterval(() => res.write(": ping\n\n"), 15_000);
    res.on("close", () => {
      clearInterval(keepAlive);
      unsubscribe();
    });
  }));

  router.get("/cascade", handler(async (_req, res) => {
    await swarm.refreshModels();
    res.json(swarm.cascadeView());
  }));

  router.get("/settings", handler((_req, res) => res.json({ settings: swarm.settings.get() })));

  router.put("/settings", handler((req, res) => res.json({ settings: swarm.setSettings(req.body?.settings) })));

  router.put("/cascade", handler(async (req, res) => {
    swarm.setCascade(req.body?.config);
    await swarm.refreshModels();
    res.json(swarm.cascadeView());
  }));

  return router;
}
