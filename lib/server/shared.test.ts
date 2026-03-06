// Two servers that share nothing but one Redis, with a device on each: what
// Vercel does when it puts two devices of one network on different instances.

import { Redis } from "ioredis";
import { afterAll, describe, expect, test } from "vitest";
import { CLOSE } from "../protocol.ts";
import { Device, network, redisUrl, startServer } from "../../test/server.ts";

const key = () => crypto.randomUUID().replaceAll("-", "");

describe.skipIf(!redisUrl)("two servers on one Redis", () => {
  const redis = new Redis(redisUrl, { lazyConnect: true });
  afterAll(() => redis.disconnect());

  test("devices on different servers find each other and handshake", async () => {
    const [one, two] = [await startServer({ store: "redis" }), await startServer({ store: "redis" })];
    const home = network();

    const laptop = await Device.connect(one, "Laptop", home);
    const phone = await Device.connect(two, "Phone", home, { kind: "phone" });
    expect(phone.hello.peers).toEqual([laptop.self]);
    expect(await laptop.next()).toEqual({ type: "join", peer: phone.self });

    laptop.signal(phone, { sid: "s1", sdp: "offer" });
    expect(await phone.next()).toEqual({ type: "signal", from: laptop.self.id, data: { sid: "s1", sdp: "offer" } });
    phone.signal(laptop, { sid: "s1", sdp: "answer" });
    expect(await laptop.next()).toEqual({ type: "signal", from: phone.self.id, data: { sid: "s1", sdp: "answer" } });

    // Order holds across servers: a burst arrives as it was sent.
    for (let i = 0; i < 50; i++) laptop.signal(phone, i);
    for (let i = 0; i < 50; i++) expect(await phone.next()).toMatchObject({ data: i });

    phone.send({ type: "rename", name: "Pixel" });
    expect(await laptop.next()).toEqual({ type: "update", peer: { ...phone.self, name: "Pixel" } });

    // A third device, on either server, is told about both.
    const tablet = await Device.connect(one, "Tablet", home, { kind: "tablet" });
    expect(tablet.hello.peers).toHaveLength(2);
    expect(tablet.hello.peers).toContainEqual(laptop.self);
    expect(tablet.hello.peers).toContainEqual({ ...phone.self, name: "Pixel" });
    expect(await phone.next()).toEqual({ type: "join", peer: tablet.self });

    phone.socket.close(1000);
    expect(await laptop.next()).toEqual({ type: "join", peer: tablet.self });
    expect(await laptop.next()).toEqual({ type: "leave", id: phone.self.id });
  });

  test("networks stay apart across servers", async () => {
    const [one, two] = [await startServer({ store: "redis" }), await startServer({ store: "redis" })];
    const [homeA, homeB] = [network(), network()];
    const a = await Device.connect(one, "A", homeA);
    const b = await Device.connect(two, "B", homeB);
    expect(b.hello.peers).toEqual([]);

    a.signal(b, { sdp: "x" });
    const a2 = await Device.connect(two, "A2", homeA);
    const b2 = await Device.connect(one, "B2", homeB);
    expect(await b.next()).toEqual({ type: "join", peer: b2.self });
    expect(await a.next()).toEqual({ type: "join", peer: a2.self });
  });

  test("a device that reconnects to the other server keeps its place", async () => {
    const [one, two] = [await startServer({ store: "redis" }), await startServer({ store: "redis" })];
    const home = network();
    const secret = key();
    const watcher = await Device.connect(one, "Watcher", home);
    const first = await Device.connect(one, "Laptop", home, { key: secret });
    expect(await watcher.next()).toEqual({ type: "join", peer: first.self });

    const second = await Device.connect(two, "Laptop", home, { key: secret });
    expect(second.self).toEqual(first.self);
    expect(second.hello.peers).toEqual([watcher.self]);
    expect(await first.closed).toBe(CLOSE.replaced);

    // Every message reaches the new connection, exactly once.
    for (let i = 0; i < 20; i++) watcher.signal(first.self.id, i);
    for (let i = 0; i < 20; i++) expect(await second.next()).toMatchObject({ data: i });
    expect(await second.within(100)).toEqual([]);
    expect(await watcher.within(100)).toEqual([]);
  });

  test("messages sent during a handover arrive exactly once", async () => {
    const [one, two] = [await startServer({ store: "redis" }), await startServer({ store: "redis" })];
    const home = network();
    const secret = key();
    const sender = await Device.connect(one, "Sender", home);
    const first = await Device.connect(one, "Laptop", home, { key: secret });
    await sender.next();

    // The sender keeps talking while the laptop moves to the other server.
    const received: unknown[] = [];
    const collect = (device: Device) =>
      device.socket.on("message", (data) => {
        const message = JSON.parse(data.toString());
        if (message.type === "signal") received.push(message.data);
      });
    collect(first);
    let sent = 0;
    const talking = setInterval(() => sender.signal(first.self.id, sent++), 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = Device.opened(two, "Laptop", home, { key: secret });
    collect(second);
    await new Promise((resolve) => second.socket.on("message", (data) => JSON.parse(data.toString()).type === "hello" && resolve(true)));
    await new Promise((resolve) => setTimeout(resolve, 50));
    clearInterval(talking);

    await expect.poll(() => received.length).toBe(sent);
    expect(received).toEqual(Array.from({ length: sent }, (_, i) => i));
  });

  test("the room limit holds across servers", async () => {
    const options = { store: "redis", maxRoomPeers: 2 } as const;
    const [one, two] = [await startServer(options), await startServer(options)];
    const home = network();
    await Device.connect(one, "A", home);
    const b = await Device.connect(two, "B", home);
    expect(await Device.opened(one, "C", home).closed).toBe(1013);
    expect(await Device.opened(two, "C", home).closed).toBe(1013);

    b.socket.close(1000);
    await b.closed;
    await expect.poll(() => Device.connect(one, "C", home).then((c) => c.hello.peers.length, () => -1)).toBe(1);
  });

  test("a device whose server died disappears from the other server's devices", async () => {
    const dying = await startServer({ store: "redis", expiryGrace: 300, lifetime: 500 });
    const surviving = await startServer({ store: "redis", expiryGrace: 300 });
    const home = network();
    const watcher = await Device.connect(surviving, "Watcher", home);
    const ghost = await Device.connect(dying, "Ghost", home);
    expect(await watcher.next()).toEqual({ type: "join", peer: ghost.self });

    dying.app.hub!.cutAll(); // no goodbye reaches Redis
    await ghost.closed;
    expect(await watcher.within(300), "still listed while it may come back").toEqual([]);
    expect(await watcher.next()).toEqual({ type: "leave", id: ghost.self.id });
    const newcomer = await Device.connect(surviving, "Newcomer", home);
    expect(newcomer.hello.peers).toEqual([watcher.self]);
  });

  test("a room exists in Redis only while someone is in it, and never without an expiry", async () => {
    const server = await startServer({ store: "redis" });
    const home = network();
    const a = await Device.connect(server, "A", home);
    const b = await Device.connect(server, "B", home);
    expect(await redis.hlen(`room:${home}`)).toBe(2);
    const ttl = await redis.pttl(`room:${home}`);
    expect(ttl).toBeGreaterThan(300_000);
    expect(ttl).toBeLessThanOrEqual(315_000);

    a.socket.close(1000);
    b.socket.close(1000);
    await expect.poll(() => redis.exists(`room:${home}`)).toBe(0);
  });

  test("Redis connections that died while nobody was connected are no trouble to the next device", async () => {
    // What a host does that freezes an idle process: by the time a device
    // arrives, Redis has long dropped the process's connections.
    const server = await startServer({ store: "redis" });
    const home = network();
    const early = await Device.connect(server, "Early", home);
    early.socket.close(1000);
    await expect.poll(() => server.app.hub!.size).toBe(0);
    const { store } = server.app.hub as unknown as { store: { commands: Redis; subscriber: Redis } };
    store.commands.disconnect(true);
    store.subscriber.disconnect(true);

    const device = await Device.connect(server, "A", home);
    const other = await Device.connect(server, "B", home);
    expect(other.hello.peers).toEqual([device.self]);
    expect(await device.next()).toEqual({ type: "join", peer: other.self });
    expect(await device.within(300), "and it is not cut off again").toEqual([]);
  });

  test("a Redis that stops answering is given up on, and its connections are made afresh", async () => {
    const server = await startServer({ store: "redis", joinTimeout: 300 });
    const home = network();
    const settled = await Device.connect(server, "Settled", home, { key: key() });

    // Redis accepts commands but answers none of them for a while, the way a
    // connection that died unnoticed behaves.
    await redis.client("PAUSE", 1000, "ALL");
    const waiting = Device.opened(server, "Waiting", home);
    expect(await waiting.closed).toBe(1011);
    expect(await settled.closed, "the others reconnect too, as events may have been missed").toBe(1006);

    await expect.poll(() => Device.connect(server, "Back", home).then((d) => d.hello.type, () => "refused"), { timeout: 5000 }).toBe("hello");
  });

  test("devices are reconnected when the server may have missed events", async () => {
    const server = await startServer({ store: "redis" });
    const device = await Device.connect(server, "A", network());
    // The connection the server listens on breaks and comes back by itself.
    const { store } = server.app.hub as unknown as { store: { subscriber: Redis } };
    store.subscriber.disconnect(true);
    expect(await device.closed).toBe(1006);
  });
});
