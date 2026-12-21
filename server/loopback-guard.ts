import type { NextFunction, Request, Response } from "express";

// Kestrel's servers run agents that execute code, so a web page the owner happens to visit must not be able to drive
// them. Two checks close the two ways in: a Host header that is not loopback (DNS rebinding points another domain at
// 127.0.0.1, and the browser then calls Kestrel as that domain), and a write whose Origin is another site (a cross-site
// POST needs no CORS preflight when its body is plain text). Requests without an Origin come from Kestrel's own
// processes, scripts and tools, and are allowed.

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function hostnameOf(value: string): string | null {
  try {
    return new URL(`http://${value}`).hostname;
  } catch {
    return null;
  }
}

/** Kestrel's own pages: the API's port and the Vite dev server's, on loopback. */
export function kestrelOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    const ports = new Set([process.env.KESTREL_PORT || "4177", process.env.KESTREL_DEV_PORT || "5177"]);
    return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) && ports.has(url.port);
  } catch {
    return false;
  }
}

export function loopbackGuard(req: Request, res: Response, next: NextFunction): void {
  const host = hostnameOf(req.headers.host ?? "");
  if (!host || !LOOPBACK_HOSTS.has(host)) {
    res.status(403).json({ error: "Kestrel answers only requests addressed to 127.0.0.1 or localhost." });
    return;
  }
  const origin = req.headers.origin;
  if (origin && !SAFE_METHODS.has(req.method) && !kestrelOrigin(origin)) {
    res.status(403).json({ error: `Kestrel refuses changes requested by another site (${origin}).` });
    return;
  }
  next();
}
