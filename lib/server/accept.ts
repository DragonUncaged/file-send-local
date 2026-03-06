// The one way a WebSocket becomes a device, shared by the two places that
// can accept one: the route handler on Vercel (app/api/ws/route.ts) and the
// Node server everywhere else (listen.ts, used by server.ts).

import type { WebSocket } from "ws";
import { CLOSE } from "../protocol.ts";
import { Hub, type HubOptions } from "./hub.ts";
import { RedisStore } from "./redis.ts";
import { loadConfig, MAX_ROOM_PEERS, originAllowed, roomKey, type Config } from "./rules.ts";
import { MemoryStore } from "./store.ts";

type Env = Record<string, string | undefined>;

/**
 * The Redis connection: REDIS_URL, or KV_URL, the second name the Upstash
 * integration from the Vercel Marketplace sets for the same address.
 */
function redisUrl(env: Env): string | undefined {
  return env.REDIS_URL || env.KV_URL || undefined;
}

/**
 * Where rooms are kept. On Vercel two devices can be served by different
 * instances, so memory is never an answer there: without Redis the site
 * says it is not set up rather than quietly showing some devices to some.
 */
export function roomStore(env: Env = process.env): "redis" | "memory" | "missing" {
  if (redisUrl(env)) return "redis";
  return env.VERCEL ? "missing" : "memory";
}

/** One server process: its settings and the connections it holds. */
export type App = {
  config: Config;
  /** Absent when the room store is missing. */
  hub: Hub | undefined;
};

export function createApp(env: Env = process.env, options: Partial<HubOptions> = {}): App {
  const config = loadConfig(env);
  const url = redisUrl(env);
  if (roomStore(env) === "missing") return { config, hub: undefined };
  // Should the subscription ever break, events may have been missed. The
  // devices are then cut off, reconnect, and are told about the room afresh.
  const store = url ? new RedisStore(url, () => hub.cutAll()) : new MemoryStore();
  const hub: Hub = new Hub(store, { maxRoomPeers: MAX_ROOM_PEERS, iceServers: config.iceServers, rest: config.rest, ...options });
  return { config, hub };
}

// Next.js can load this module more than once in development, so the app of
// this process is kept on globalThis rather than in a module variable.
const shared = globalThis as typeof globalThis & { fileSendLocal?: App };

/** The app of this process, made from the environment on first use. */
export function sharedApp(): App {
  return (shared.fileSendLocal ??= createApp());
}

/** Why an upgrade request is turned away before the upgrade, if it is. */
export function refusal(
  app: App,
  headers: { upgrade?: string | null; origin?: string | null; host?: string | null },
): Response | undefined {
  if (headers.upgrade?.toLowerCase() !== "websocket") {
    return Response.json(
      { error: "this endpoint speaks WebSocket only" },
      { status: 426, statusText: "Upgrade Required", headers: { Upgrade: "websocket" } },
    );
  }
  if (!originAllowed(headers.origin ?? undefined, headers.host ?? undefined, app.config.allowedOrigins)) {
    return Response.json({ error: "this origin may not connect" }, { status: 403, statusText: "Forbidden" });
  }
  return undefined;
}

/**
 * Connects one device: it joins the room of its network. `lifetime` is how
 * long the host lets the connection live, in milliseconds.
 */
export function accept(app: App, socket: WebSocket, url: URL, address: string | undefined, lifetime: number): void {
  if (!app.hub) return socket.close(CLOSE.notConfigured, "Redis is not configured");
  app.hub.connect(socket, {
    room: roomKey(address),
    name: url.searchParams.get("name") ?? "",
    kind: url.searchParams.get("kind") ?? "",
    key: url.searchParams.get("key"),
    lifetime,
  });
}
