// The server for everywhere that is not Vercel: local development, the tests
// and `pnpm start`. It is Next.js with one addition. Next.js cannot accept a
// WebSocket by itself, and @vercel/functions can only do it on Vercel, so
// /api/ws is accepted here and handed to the same code Vercel runs.
//
// Node runs this file as it is, without a build step. That is why it and
// everything under lib/server import each other with the .ts extension.

import { createServer } from "node:http";
import next from "next";
import { roomStore, sharedApp } from "./lib/server/accept.ts";
import { serveWebSockets } from "./lib/server/listen.ts";

const dev = process.env.NODE_ENV !== "production";
const port = Number(process.env.PORT || 3000);
/** How long a connection lives. The default is Vercel's limit, so a local run behaves like the hosted one. */
const lifetime = Number(process.env.WS_MAX_SECONDS || 300) * 1000;

// Next.js ends any upgrade on a path that is one of its routes, and /api/ws
// is one; an upgrade on a path it does not know it leaves hanging. So its
// upgrade listener goes on a server of its own, which is only shown the
// upgrades meant for it: hot reloading in development.
const nextUpgrades = createServer();
const site = next({ dev, httpServer: nextUpgrades });
const handle = site.getRequestHandler();
await site.prepare();

const app = sharedApp();
const server = createServer((request, response) => void handle(request, response));
serveWebSockets(server, app, lifetime, (request, socket, head) => {
  return dev && request.url?.startsWith("/_next/") === true && nextUpgrades.emit("upgrade", request, socket, head);
});

// Rehearses a server process dying: every connection is cut without a close
// frame, and the pages reconnect by themselves. `kill -USR2 <pid>`.
process.on("SIGUSR2", () => app.hub?.cutAll());

server.listen(port, () => {
  const store = roomStore();
  const rooms = store === "missing" ? "no rooms: Redis is not configured" : `rooms in ${store}`;
  console.log(`file-send-local on http://localhost:${port} (${dev ? "development" : "production"}, ${rooms})`);
});
