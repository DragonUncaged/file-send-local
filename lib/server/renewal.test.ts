// A host may end any connection after a few minutes, and a server process
// can die. Neither may cost a device its place in the room.

import { describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { CLOSE } from "../protocol.ts";
import { Device, network, startServer, stores } from "../../test/server.ts";
import { Hub } from "./hub.ts";
import { loadConfig } from "./rules.ts";
import { MemoryStore } from "./store.ts";

const key = () => crypto.randomUUID().replaceAll("-", "");

describe.each(stores)("rooms in %s", (store) => {
  test("a reconnect with the same key is the same device, and the room does not notice", async () => {
    const server = await startServer({ store });
    const home = network();
    const secret = key();
    const first = await Device.connect(server, "Laptop", home, { key: secret });
    const other = await Device.connect(server, "Phone", home);
    await first.next(); // the phone joined

    const second = await Device.connect(server, "Laptop", home, { key: secret });
    expect(second.self).toEqual(first.self);
    expect(second.hello.peers).toEqual([other.self]);
    expect(await first.closed).toBe(CLOSE.replaced);

    // The phone heard nothing, and what it sends reaches the new connection, once.
    other.signal(first.self.id, "after");
    expect(await second.next()).toEqual({ type: "signal", from: other.self.id, data: "after" });
    second.signal(other, "back");
    expect(await other.next()).toEqual({ type: "signal", from: first.self.id, data: "back" });
    expect(await second.within(100)).toEqual([]);

    // Only now does the device leave.
    second.socket.close(1000);
    expect(await other.next()).toEqual({ type: "leave", id: first.self.id });
  });

  test("a reconnect under a new name is announced as a rename", async () => {
    const server = await startServer({ store });
    const home = network();
    const secret = key();
    const first = await Device.connect(server, "Laptop", home, { key: secret });
    const other = await Device.connect(server, "Phone", home);
    await Device.connect(server, "Desk", home, { key: secret });
    expect(await other.next()).toEqual({ type: "update", peer: { ...first.self, name: "Desk" } });
  });

  test("an id cannot be claimed without its key", async () => {
    const server = await startServer({ store });
    const home = network();
    const victim = await Device.connect(server, "Victim", home, { key: key() });
    const thief = await Device.connect(server, "Thief", home, { key: victim.self.id });
    const anonymous = await Device.connect(server, "Anonymous", home);
    expect(new Set([victim.self.id, thief.self.id, anonymous.self.id]).size).toBe(3);
    expect(thief.hello.peers).toEqual([victim.self]);
  });

  test("a connection is told to renew before it reaches its limit, then ended", async () => {
    const server = await startServer({ store, lifetime: 600 });
    const started = Date.now();
    const device = await Device.connect(server, "A", network());
    expect(await device.next()).toEqual({ type: "renew" });
    expect(Date.now() - started).toBeLessThan(550);
    expect(await device.closed).toBe(CLOSE.renew);
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
  });

  test("what a device sent on its old connection before it knew of the new one still arrives", async () => {
    const server = await startServer({ store, handover: 400 });
    const home = network();
    const secret = key();
    const first = await Device.connect(server, "Laptop", home, { key: secret });
    const other = await Device.connect(server, "Phone", home);
    await first.next(); // the phone joined

    // The server has switched to the second connection. The device learns
    // that a moment later, and until then it uses the first.
    const second = await Device.connect(server, "Laptop", home, { key: secret });
    first.signal(other.self.id, "on the old connection");
    first.send({ type: "rename", name: "Not from here" });
    expect(await other.next()).toEqual({ type: "signal", from: first.self.id, data: "on the old connection" });

    // Nothing more is sent on the first, and the server closes it by itself.
    other.signal(first.self.id, "answer");
    expect(await second.next()).toEqual({ type: "signal", from: other.self.id, data: "answer" });
    expect(await first.within(0)).toEqual([]);
    expect(await first.closed).toBe(CLOSE.replaced);
    expect(await other.within(50)).toEqual([]);
    expect(server.app.hub!.size).toBe(2);
  });

  test("a device that renews in time is never away", async () => {
    const lasting = await startServer({ store });
    const brief = await startServer({ app: lasting.app, lifetime: 400 });
    const home = network();
    const watcher = await Device.connect(lasting, "Watcher", home);
    const secret = key();

    // Five connections in a row, each opened when the last one says so.
    let device = await Device.connect(brief, "Laptop", home, { key: secret });
    const id = device.self.id;
    expect(await watcher.next()).toEqual({ type: "join", peer: device.self });
    for (let i = 0; i < 4; i++) {
      expect(await device.next()).toEqual({ type: "renew" });
      const next = await Device.connect(brief, "Laptop", home, { key: secret });
      expect(next.self.id).toBe(id);
      expect(next.hello.peers).toEqual([watcher.self]);
      expect(await device.closed).toBe(CLOSE.replaced);
      device = next;
    }
    expect(await watcher.within(100)).toEqual([]);
  });

  test("a device cut at the limit keeps its place until it is back", async () => {
    const lasting = await startServer({ store, expiryGrace: 3000 });
    const brief = await startServer({ app: lasting.app, lifetime: 300 });
    const home = network();
    const watcher = await Device.connect(lasting, "Watcher", home);
    const secret = key();

    const first = await Device.connect(brief, "Laptop", home, { key: secret });
    expect(await watcher.next()).toEqual({ type: "join", peer: first.self });
    expect(await first.closed).toBe(CLOSE.renew);
    const second = await Device.connect(lasting, "Laptop", home, { key: secret });
    expect(second.self).toEqual(first.self);
    expect(second.hello.peers).toEqual([watcher.self]);
    expect(await watcher.within(200)).toEqual([]);
  });

  test("a device whose server died disappears once its entry expires", async () => {
    const lasting = await startServer({ store, expiryGrace: 300 });
    const brief = await startServer({ app: lasting.app, lifetime: 300 });
    const home = network();
    const watcher = await Device.connect(lasting, "Watcher", home);

    const ghost = await Device.connect(brief, "Ghost", home);
    expect(await watcher.next()).toEqual({ type: "join", peer: ghost.self });
    const cut = Date.now();
    await ghost.closed; // cut, and it never comes back

    // Gone from the list after the lifetime plus the grace, and not before.
    expect(await watcher.next()).toEqual({ type: "leave", id: ghost.self.id });
    expect(Date.now() - cut).toBeGreaterThanOrEqual(250);
    expect(Date.now() - cut).toBeLessThan(1500);
    const newcomer = await Device.connect(lasting, "Newcomer", home);
    expect(newcomer.hello.peers).toEqual([watcher.self]);
  });

  test("devices cut off without a word take their places back", async () => {
    const server = await startServer({ store });
    const home = network();
    const [keyA, keyB] = [key(), key()];
    const a = await Device.connect(server, "A", home, { key: keyA });
    const b = await Device.connect(server, "B", home, { key: keyB });

    server.app.hub!.cutAll();
    expect(await a.closed).toBe(1006);
    expect(await b.closed).toBe(1006);

    const a2 = await Device.connect(server, "A", home, { key: keyA });
    expect(a2.hello.peers).toEqual([b.self]);
    const b2 = await Device.connect(server, "B", home, { key: keyB });
    expect(b2.hello.peers).toEqual([a.self]);
    expect(await a2.within(100)).toEqual([]);
  });

  test("a device that vanished is removed when it stops answering pings", async () => {
    const server = await startServer({ store, pingInterval: 100 });
    const home = network();
    const vanishing = await Device.connect(server, "Vanishing", home);
    const watcher = await Device.connect(server, "Watcher", home);
    expect(await watcher.within(350), "a device that answers stays").toEqual([]);

    (vanishing.socket as WebSocket & { _socket: { pause(): void } })._socket.pause();
    expect(await watcher.next()).toEqual({ type: "leave", id: vanishing.self.id });
  });
});

test("a device the store does not let in within its time is turned away, and the store is told", async () => {
  let resets = 0;
  const store = Object.assign(new MemoryStore(), {
    join: () => new Promise<undefined>(() => {}), // never answers
    reset: () => void resets++,
  });
  const hub = new Hub(store, { maxRoomPeers: 8, iceServers: [], joinTimeout: 200 });
  const server = await startServer({ app: { config: loadConfig({}), hub } });

  const started = Date.now();
  const device = Device.opened(server, "A");
  expect(await device.closed).toBe(1011);
  expect(Date.now() - started).toBeGreaterThanOrEqual(190);
  expect(resets).toBe(1);
  expect(hub.size).toBe(0);
  await hub.close();
});
