// The page's side of the connection, against a real server: Node has the
// same WebSocket the browser has.

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Peer } from "../protocol";
import { Device, startServer, type TestServer } from "../../test/server";
import { Signaling } from "./signaling";

type Seen = {
  hellos: Peer[];
  /** Every list of devices the page was given, oldest first. */
  lists: string[][];
  signals: unknown[];
  offline: (string | undefined)[];
  /** How often the page was told it paused. */
  paused: number;
};

const pages: Signaling[] = [];

// The little of the page the connection code touches.
const visibility = new Set<() => void>();
const fakeDocument = {
  hidden: false,
  addEventListener: (_: string, listener: () => void) => void visibility.add(listener),
  removeEventListener: (_: string, listener: () => void) => void visibility.delete(listener),
};

/** Hides the page or brings it back into view, as switching tabs does. */
function hide(hidden: boolean): void {
  fakeDocument.hidden = hidden;
  for (const listener of [...visibility]) listener();
}

const used = new Set<() => void>();

/** Someone moves the pointer over the page. */
function use(): void {
  for (const listener of [...used]) listener();
}

beforeEach(() => {
  fakeDocument.hidden = false;
  vi.stubGlobal("window", {
    addEventListener: (type: string, listener: () => void) => type === "pointermove" && used.add(listener),
    removeEventListener: (_: string, listener: () => void) => void used.delete(listener),
  });
  vi.stubGlobal("document", fakeDocument);
});

afterEach(() => {
  for (const page of pages.splice(0)) page.close();
  vi.unstubAllGlobals();
});

/** Opens the page's connection to the server and records what it tells the page. */
function page(server: TestServer, name: string): { signaling: Signaling; seen: Seen } {
  vi.stubGlobal("location", { protocol: "http:", host: server.host });
  const seen: Seen = { hellos: [], lists: [], signals: [], offline: [], paused: 0 };
  const signaling = new Signaling(name, "desktop", {
    onHello: (self) => seen.hellos.push(self),
    onPeers: (peers) => seen.lists.push(peers.map((peer) => peer.name)),
    onSignal: (from, data) => seen.signals.push([from.name, data]),
    onOffline: (reason) => seen.offline.push(reason),
    onPaused: () => seen.paused++,
  });
  pages.push(signaling);
  return { signaling, seen };
}

const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

test("the page learns who is there and exchanges handshake messages", async () => {
  const server = await startServer();
  const other = await Device.connect(server, "Phone");
  const { signaling, seen } = page(server, "Laptop");

  await expect.poll(() => seen.lists.at(-1)).toEqual(["Phone"]);
  expect(seen.hellos).toMatchObject([{ name: "Laptop", kind: "desktop" }]);
  expect(signaling.iceServers).toEqual(["stun:stun.example:3478"]);
  expect(await other.next()).toEqual({ type: "join", peer: seen.hellos[0] });

  signaling.signal(other.self.id, { sid: "s1" });
  expect(await other.next()).toEqual({ type: "signal", from: seen.hellos[0]!.id, data: { sid: "s1" } });
  other.signal(seen.hellos[0]!.id, "answer");
  await expect.poll(() => seen.signals).toEqual([["Phone", "answer"]]);

  signaling.rename("Desk");
  expect(await other.next()).toEqual({ type: "update", peer: { ...seen.hellos[0]!, name: "Desk" } });
});

test("connections ending at the host's limit go unnoticed, on both sides", async () => {
  const lasting = await startServer({ handover: 5000 });
  const brief = await startServer({ app: lasting.app, lifetime: 500 });
  const other = await Device.connect(lasting, "Phone");
  const { signaling, seen } = page(brief, "Laptop");
  await expect.poll(() => seen.hellos.length).toBe(1);
  const self = seen.hellos[0]!;
  expect(await other.next()).toEqual({ type: "join", peer: self });

  // Several connections come and go, each replaced before its end. All the
  // while messages flow both ways and none is lost or doubled.
  // (Slowly enough to stay under the server's limit of 30 messages a second.)
  let sent = 0;
  const talking = setInterval(() => {
    signaling.signal(other.self.id, sent);
    other.signal(self.id, sent++);
  }, 40);
  await expect.poll(() => seen.hellos.length, { timeout: 5000 }).toBeGreaterThanOrEqual(6);
  clearInterval(talking);
  await pause(100);

  const numbers = Array.from({ length: sent }, (_, i) => i);
  expect(seen.signals).toEqual(numbers.map((i) => ["Phone", i]));
  const heard = await other.within(0);
  expect(heard).toEqual(numbers.map((i) => ({ type: "signal", from: self.id, data: i })));
  expect(new Set(seen.hellos.map((hello) => hello.id))).toEqual(new Set([self.id]));
  expect(seen.lists.every((list) => list.join() === "Phone"), "the list never went empty").toBe(true);
  expect(seen.offline).toEqual([]);
});

test("a connection that is cut comes back with the same identity, and the list stays up", async () => {
  const server = await startServer();
  const secret = "b".repeat(32);
  const other = await Device.connect(server, "Phone", undefined, { key: secret });
  const { seen } = page(server, "Laptop");
  await expect.poll(() => seen.hellos.length).toBe(1);
  await other.next(); // the laptop joined

  // The server drops every connection without a close frame, as a host
  // killing the process would. Both devices come back.
  server.app.hub!.cutAll();
  await other.closed;
  const back = await Device.connect(server, "Phone", undefined, { key: secret });
  await expect.poll(() => seen.hellos.length).toBe(2);

  expect(seen.hellos[1]).toEqual(seen.hellos[0]);
  expect(back.hello.peers).toEqual([seen.hellos[0]]);
  expect(seen.offline).toEqual([]);
  expect(seen.lists.every((list) => list.join() === "Phone"), "the list never went empty").toBe(true);
});

test("a handshake message written while the connection is away is sent once it is back", async () => {
  const server = await startServer();
  const other = await Device.connect(server, "Phone");
  const { signaling, seen } = page(server, "Laptop");
  await expect.poll(() => seen.hellos.length).toBe(1);
  await other.next(); // the laptop joined

  (signaling as unknown as { socket: WebSocket }).socket.close();
  signaling.signal(other.self.id, "written while away");
  for (;;) {
    const message = await other.next();
    if (message.type !== "signal") continue; // the laptop leaving and joining again
    expect(message).toEqual({ type: "signal", from: seen.hellos[0]!.id, data: "written while away" });
    break;
  }
  expect(seen.offline).toEqual([]);
});

test("the page says so when the server stays away, and recovers when it returns", async () => {
  const server = await startServer();
  await Device.connect(server, "Phone");
  const { seen } = page(server, "Laptop");
  await expect.poll(() => seen.lists.at(-1)).toEqual(["Phone"]);

  await server.close();
  await pause(3000);
  expect(seen.offline, "not yet: a short gap is not worth a word").toEqual([]);
  await expect.poll(() => seen.offline, { timeout: 3000 }).toEqual([undefined]);
  expect(seen.lists.at(-1)).toEqual([]);
});

test("the page says why when the site has no Redis on Vercel", async () => {
  const server = await startServer({ env: { VERCEL: "1" } });
  const { seen } = page(server, "Laptop");
  await expect.poll(() => seen.offline[0]).toMatch(/Redis is not configured/);
  expect(seen.hellos).toEqual([]);
});

test("where the host asks for it, a page out of view leaves the network until it is looked at", async () => {
  const server = await startServer({ env: { HIDDEN_DISCONNECT_SECONDS: "0.3" } });
  const other = await Device.connect(server, "Phone");
  const { signaling, seen } = page(server, "Laptop");
  await expect.poll(() => seen.hellos.length).toBe(1);
  const self = seen.hellos[0]!;
  expect(await other.next()).toEqual({ type: "join", peer: self });

  // Out of view, but a send waits for an answer: it stays.
  let busy = true;
  signaling.busy = () => busy;
  hide(true);
  expect(await other.within(800)).toEqual([]);

  // Answered: it leaves, and has nobody to tell.
  busy = false;
  expect(await other.next()).toEqual({ type: "leave", id: self.id });
  expect(seen.offline).toEqual([]);
  expect(seen.paused).toBe(0);
  expect(seen.lists.at(-1)).toEqual(["Phone"]);

  // Looked at again: back at once, as the same device.
  hide(false);
  expect(await other.next()).toEqual({ type: "join", peer: self });
  await expect.poll(() => seen.hellos.length).toBe(2);
  expect(seen.offline).toEqual([]);

  // A glance away that ends before the time is up changes nothing.
  hide(true);
  await pause(100);
  hide(false);
  expect(await other.within(500)).toEqual([]);
});

test("where the host asks for it, a page in view that nobody uses pauses, and is back at a touch", async () => {
  const server = await startServer({ env: { IDLE_DISCONNECT_SECONDS: "0.4" } });
  const other = await Device.connect(server, "Phone");
  const { signaling, seen } = page(server, "Laptop");
  await expect.poll(() => seen.hellos.length).toBe(1);
  const self = seen.hellos[0]!;
  expect(await other.next()).toEqual({ type: "join", peer: self });

  // In use: it stays, however long.
  const using = setInterval(use, 100);
  expect(await other.within(1000)).toEqual([]);
  clearInterval(using);

  // Left alone while a transfer is being set up: it stays.
  let busy = true;
  signaling.busy = () => busy;
  expect(await other.within(1000)).toEqual([]);
  expect(seen.paused).toBe(0);

  // Left alone with nothing to wait for: it leaves, says so, and keeps showing the devices.
  busy = false;
  expect(await other.next()).toEqual({ type: "leave", id: self.id });
  expect(seen.paused).toBe(1);
  expect(seen.offline).toEqual([]);
  expect(seen.lists.at(-1)).toEqual(["Phone"]);
  expect(await other.within(600)).toEqual([]);

  // Touched: back at once, as the same device, and the pause starts counting again.
  use();
  expect(await other.next()).toEqual({ type: "join", peer: self });
  await expect.poll(() => seen.hellos.length).toBe(2);
  expect(seen.offline).toEqual([]);
  expect(await other.next()).toEqual({ type: "leave", id: self.id });
  expect(seen.paused).toBe(2);

  // Going out of view and coming back is a return too.
  hide(true);
  expect(await other.within(300)).toEqual([]);
  hide(false);
  expect(await other.next()).toEqual({ type: "join", peer: self });
});

test("what is written during a pause is sent once the page is back", async () => {
  const server = await startServer({ env: { IDLE_DISCONNECT_SECONDS: "0.2" } });
  const other = await Device.connect(server, "Phone");
  const { signaling, seen } = page(server, "Laptop");
  await expect.poll(() => seen.hellos.length).toBe(1);
  const self = seen.hellos[0]!;
  await other.next(); // the laptop joined
  expect(await other.next()).toEqual({ type: "leave", id: self.id });

  // The click that starts a send is itself the touch that reconnects.
  use();
  signaling.signal(other.self.id, "offer");
  expect(await other.next()).toEqual({ type: "join", peer: self });
  expect(await other.next()).toEqual({ type: "signal", from: self.id, data: "offer" });
});

test("a page stays connected, in view or not, where the host sets no limit", async () => {
  const server = await startServer();
  const other = await Device.connect(server, "Phone");
  const { seen } = page(server, "Laptop");
  await expect.poll(() => seen.hellos.length).toBe(1);
  await other.next(); // the laptop joined
  expect(await other.within(400)).toEqual([]);
  hide(true);
  expect(await other.within(600)).toEqual([]);
  expect(seen.paused).toBe(0);
});
