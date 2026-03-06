// What the server tests share: real server processes' worth of code on real
// sockets, minus Next.js, and devices that talk to them over WebSockets.

import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, inject } from "vitest";
import { WebSocket } from "ws";
import type { Peer, ServerMessage } from "../lib/protocol.ts";
import { createApp, type App } from "../lib/server/accept.ts";
import { serveWebSockets } from "../lib/server/listen.ts";

/** The stores to run a test against: Redis only when the run has one. */
export const stores: ("memory" | "redis")[] = inject("redisUrl") ? ["memory", "redis"] : ["memory"];
export const redisUrl = inject("redisUrl");

export type TestServer = {
  app: App;
  /** host:port */
  host: string;
  close(): Promise<void>;
};

type Options = {
  /** Listen for an app that is already running, e.g. with another lifetime, instead of starting one. */
  app?: App;
  store?: "memory" | "redis";
  env?: Record<string, string>;
  maxRoomPeers?: number;
  /** How long a connection lives, in milliseconds. */
  lifetime?: number;
  expiryGrace?: number;
  pingInterval?: number;
  joinTimeout?: number;
  handover?: number;
};

const running: TestServer[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
});

/**
 * Starts a server that is stopped when the test ends. It trusts loopback as
 * a proxy, so a test can place devices on different networks with
 * X-Forwarded-For.
 */
export async function startServer(options: Options = {}): Promise<TestServer> {
  const env = {
    TRUSTED_PROXIES: "127.0.0.0/8,::1",
    ICE_SERVERS: "stun:stun.example:3478",
    ...(options.store === "redis" ? { REDIS_URL: redisUrl } : {}),
    ...options.env,
  };
  const { expiryGrace, pingInterval, joinTimeout, handover } = options;
  const app =
    options.app ??
    createApp(env, {
      maxRoomPeers: options.maxRoomPeers ?? 8,
      ...(expiryGrace === undefined ? {} : { expiryGrace }),
      ...(pingInterval === undefined ? {} : { pingInterval }),
      ...(joinTimeout === undefined ? {} : { joinTimeout }),
      // Test devices do not close a connection that was replaced, and the
      // tests should not wait five seconds each for the server to do it.
      handover: handover ?? 100,
    });
  const http = createServer((_, response) => response.writeHead(404).end());
  serveWebSockets(http, app, options.lifetime ?? 300_000);
  const connections = new Set<Socket>();
  http.on("connection", (socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));

  const server: TestServer = {
    app,
    host: `127.0.0.1:${(http.address() as AddressInfo).port}`,
    async close() {
      if (!options.app) await app.hub?.close();
      for (const socket of connections) socket.destroy();
      await new Promise((resolve) => http.close(resolve));
    },
  };
  running.push(server);
  return server;
}

let networks = 0;
/** A public address no other test uses, so tests sharing one Redis stay apart. */
export function network(): string {
  networks++;
  return `198.18.${Math.floor(Math.random() * 256)}.${networks % 256}`;
}

type DeviceOptions = { key?: string; kind?: string; headers?: Record<string, string> };

function open(server: TestServer, name: string, network: string | undefined, options: DeviceOptions = {}): WebSocket {
  const query = new URLSearchParams({ name, kind: options.kind ?? "desktop", ...(options.key ? { key: options.key } : {}) });
  return new WebSocket(`ws://${server.host}/api/ws?${query}`, {
    headers: { ...(network ? { "X-Forwarded-For": network } : {}), ...options.headers },
  });
}

/** The HTTP status a refused upgrade was answered with, or 101 when it was accepted. */
export function upgradeStatus(server: TestServer, headers: Record<string, string>): Promise<number> {
  const socket = open(server, "X", undefined, { headers });
  return new Promise((resolve, reject) => {
    socket.on("open", () => {
      socket.terminate();
      resolve(101);
    });
    socket.on("unexpected-response", (_, response) => resolve(response.statusCode ?? 0));
    socket.on("error", reject);
  });
}

export class Device {
  /** The first message: this device, and who was already there. */
  hello!: Extract<ServerMessage, { type: "hello" }>;
  self!: Peer;
  /** Resolves with the close code once the connection ends. */
  closed: Promise<number>;
  private inbox: ServerMessage[] = [];
  private waiting?: (message: ServerMessage) => void;

  constructor(readonly socket: WebSocket) {
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as ServerMessage;
      if (this.waiting) this.waiting(message);
      else this.inbox.push(message);
    });
    this.closed = new Promise((resolve) => socket.on("close", (code) => resolve(code)));
    socket.on("error", () => {});
  }

  /** Joins a device from the given network and reads its hello. */
  static async connect(server: TestServer, name: string, network?: string, options?: DeviceOptions): Promise<Device> {
    const device = new Device(open(server, name, network, options));
    const first = await device.next();
    if (first.type !== "hello") throw new Error(`${name} got ${JSON.stringify(first)} first, want hello`);
    device.hello = first;
    device.self = first.self;
    return device;
  }

  /** A device that is connected but has not read anything yet. */
  static opened(server: TestServer, name: string, network?: string, options?: DeviceOptions): Device {
    return new Device(open(server, name, network, options));
  }

  /** The next message from the server; fails when none comes. */
  next(): Promise<ServerMessage> {
    const queued = this.inbox.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no message within 5 seconds")), 5000);
      this.waiting = (message) => {
        clearTimeout(timer);
        this.waiting = undefined;
        resolve(message);
      };
    });
  }

  /** What arrives within the given time; for showing that nothing does. */
  async within(milliseconds: number): Promise<ServerMessage[]> {
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
    return this.inbox.splice(0);
  }

  send(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }

  signal(to: Device | string, data: unknown): void {
    this.send({ type: "signal", to: typeof to === "string" ? to : to.self.id, data });
  }
}
