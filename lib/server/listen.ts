// WebSockets on a plain Node HTTP server, for everywhere that is not Vercel.

import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { accept, refusal, type App } from "./accept.ts";
import { clientAddress, MAX_MESSAGE_BYTES } from "./rules.ts";

/** Takes an upgrade for another path, or returns false to have it refused. */
type Upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => boolean;

const refuse = (socket: Duplex, status: number, text: string) =>
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);

/**
 * Accepts the upgrades for /api/ws on `server`, each living for `lifetime`
 * milliseconds at most. An upgrade for any other path is offered to
 * `otherwise`, and refused when that does not take it.
 */
export function serveWebSockets(server: Server, app: App, lifetime: number, otherwise?: Upgrade): void {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname !== "/api/ws") {
      if (!otherwise?.(request, socket, head)) refuse(socket, 404, "Not Found");
      return;
    }

    const { upgrade, origin, host } = request.headers;
    const refused = refusal(app, { upgrade, origin, host });
    if (refused) return void refuse(socket, refused.status, refused.statusText);
    const address = clientAddress(request.socket.remoteAddress, request.headers, app.config);
    sockets.handleUpgrade(request, socket, head, (accepted) => accept(app, accepted, url, address, lifetime));
  });
}
