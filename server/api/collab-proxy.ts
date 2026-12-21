import { type IncomingMessage, request, type Server } from "node:http";
import type { Duplex } from "node:stream";

// Forwards WebSocket upgrades on /collab to kestrel-bridge, which hosts the collaboration hub, so the UI keeps
// talking to one origin. Every other upgrade is refused.

export function proxyCollabUpgrades(server: Server, bridgePort: number): void {
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (new URL(req.url ?? "/", "http://api").pathname !== "/collab") return void socket.destroy();
    const upstream = request({ host: "127.0.0.1", port: bridgePort, method: req.method, path: req.url, headers: req.headers });
    upstream.on("upgrade", (res, bridgeSocket, bridgeHead) => {
      const lines = [`HTTP/1.1 ${res.statusCode ?? 101} ${res.statusMessage ?? "Switching Protocols"}`];
      for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (bridgeHead.length) socket.write(bridgeHead);
      if (head.length) bridgeSocket.write(head);
      bridgeSocket.pipe(socket).pipe(bridgeSocket);
      const close = () => {
        bridgeSocket.destroy();
        socket.destroy();
      };
      bridgeSocket.on("error", close);
      socket.on("error", close);
      bridgeSocket.on("close", close);
      socket.on("close", close);
    });
    upstream.on("response", (res) => {
      socket.end(`HTTP/1.1 ${res.statusCode ?? 502} ${res.statusMessage ?? "Bad Gateway"}\r\n\r\n`);
      res.resume();
    });
    upstream.on("error", () => socket.destroy());
    upstream.end();
  });
}
