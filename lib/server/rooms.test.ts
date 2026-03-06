// The server's behaviour as devices see it, over real WebSockets, with rooms
// in memory and in Redis.

import { describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { MAX_MESSAGE_BYTES, MESSAGE_BURST } from "./rules.ts";
import { Device, network, startServer, stores, upgradeStatus } from "../../test/server.ts";

describe.each(stores)("rooms in %s", (store) => {
  test("devices on one network find each other and handshake", async () => {
    const server = await startServer({ store });
    const home = network();

    const laptop = await Device.connect(server, "Laptop", home);
    expect(laptop.hello.peers).toEqual([]);
    expect(laptop.hello.network).toBe(home);
    expect(laptop.hello.iceServers).toEqual(["stun:stun.example:3478"]);
    expect(laptop.self).toEqual({ id: laptop.self.id, name: "Laptop", kind: "desktop" });

    const phone = await Device.connect(server, "Phone", home, { kind: "phone" });
    expect(phone.hello.peers).toEqual([laptop.self]);
    expect(phone.self.kind).toBe("phone");
    expect(await laptop.next()).toEqual({ type: "join", peer: phone.self });

    // The WebRTC handshake: offer one way, answer back, both relayed as is.
    laptop.signal(phone, { sid: "s1", sdp: "offer" });
    expect(await phone.next()).toEqual({ type: "signal", from: laptop.self.id, data: { sid: "s1", sdp: "offer" } });
    phone.signal(laptop, { sid: "s1", sdp: "answer" });
    expect(await laptop.next()).toEqual({ type: "signal", from: phone.self.id, data: { sid: "s1", sdp: "answer" } });

    phone.send({ type: "rename", name: "Pixel" });
    expect(await laptop.next()).toEqual({ type: "update", peer: { ...phone.self, name: "Pixel" } });

    phone.socket.close(1000);
    expect(await laptop.next()).toEqual({ type: "leave", id: phone.self.id });
  });

  test("devices on different networks stay apart", async () => {
    const server = await startServer({ store });
    const [homeA, homeB] = [network(), network()];

    const a = await Device.connect(server, "A", homeA);
    const b = await Device.connect(server, "B", homeB);
    expect(b.hello.peers).toEqual([]);

    // A signal aimed across networks goes nowhere. The next thing each
    // device hears is a neighbour joining its own network.
    a.signal(b, { sdp: "x" });
    const a2 = await Device.connect(server, "A2", homeA);
    const b2 = await Device.connect(server, "B2", homeB);
    expect(await b.next()).toEqual({ type: "join", peer: b2.self });
    expect(await a.next()).toEqual({ type: "join", peer: a2.self });
  });

  test("a signal reaches only the device it names", async () => {
    const server = await startServer({ store });
    const home = network();
    const a = await Device.connect(server, "A", home);
    const b = await Device.connect(server, "B", home);
    const c = await Device.connect(server, "C", home);
    await a.next(); // B joined
    await a.next(); // C joined
    await b.next(); // C joined

    a.signal("nobody", {});
    a.signal(a, {}); // not to itself either
    a.signal(b, { sid: "s1", candidate: { x: 1 } });
    b.signal(a, "done");
    expect(await b.next()).toEqual({ type: "signal", from: a.self.id, data: { sid: "s1", candidate: { x: 1 } } });
    // The sender got nothing back but B's reply, and C heard none of it.
    expect(await a.next()).toEqual({ type: "signal", from: b.self.id, data: "done" });
    expect(await c.within(100)).toEqual([]);
  });

  test("a device that leaves frees its place", async () => {
    const server = await startServer({ store, maxRoomPeers: 2 });
    const [home, other] = [network(), network()];
    await Device.connect(server, "A", home);
    const b = await Device.connect(server, "B", home);

    // A full room turns the third device away; other rooms are unaffected.
    const c = Device.opened(server, "C", home);
    expect(await c.closed).toBe(1013);
    await Device.connect(server, "D", other);

    b.socket.close(1000);
    await b.closed;
    await expect.poll(() => Device.connect(server, "C", home).then((c) => c.hello.peers.length, () => -1)).toBe(1);
  });

  test("nothing is kept once everybody left", async () => {
    const server = await startServer({ store });
    const home = network();
    const a = await Device.connect(server, "A", home);
    const b = await Device.connect(server, "B", home);
    a.socket.close(1000);
    b.socket.close(1000);
    await Promise.all([a.closed, b.closed]);
    await expect.poll(() => server.app.hub!.size).toBe(0);

    // The room is new again for whoever comes next.
    const later = await Device.connect(server, "Later", home);
    expect(later.hello.peers).toEqual([]);
  });

  test("a rename is cleaned, announced once, and seen by newcomers", async () => {
    const server = await startServer({ store });
    const home = network();
    const a = await Device.connect(server, "A", home);
    const b = await Device.connect(server, "B", home);
    await a.next(); // B joined

    a.send({ type: "rename", name: "  Kitchen\n iPad  " });
    expect(await b.next()).toEqual({ type: "update", peer: { ...a.self, name: "Kitchen iPad" } });

    // A rename to the same name is not announced, and the renamed device is
    // never told about itself: the next thing either hears is C joining.
    a.send({ type: "rename", name: "Kitchen iPad" });
    const c = await Device.connect(server, "C", home);
    expect(c.hello.peers).toContainEqual({ ...a.self, name: "Kitchen iPad" });
    expect(await a.next()).toEqual({ type: "join", peer: c.self });
    expect(await b.next()).toEqual({ type: "join", peer: c.self });
  });

  test("names and kinds from the request are cleaned", async () => {
    const server = await startServer({ store });
    const a = await Device.connect(server, "  \u202eevil\tname  ", network(), { kind: "<b>" });
    expect(a.self).toMatchObject({ name: "evil name", kind: "desktop" });
    const b = await Device.connect(server, "", network(), { kind: "tablet" });
    expect(b.self).toMatchObject({ name: "Unnamed device", kind: "tablet" });
  });

  describe("misbehaving devices are disconnected", () => {
    test("oversized message", async () => {
      const server = await startServer({ store });
      const a = await Device.connect(server, "A", network());
      a.signal("x", "x".repeat(MAX_MESSAGE_BYTES));
      expect(await a.closed).toBe(1009);
    });

    test("message flood", async () => {
      const server = await startServer({ store });
      const home = network();
      const a = await Device.connect(server, "A", home);
      const b = await Device.connect(server, "B", home);
      for (let i = 0; i < MESSAGE_BURST * 3; i++) a.socket.send('{"type":"rename","name":"x"}');
      expect(await a.closed).toBe(1008);

      // The room hears the flooder leave.
      for (;;) {
        const message = await b.next();
        if (message.type !== "leave") continue;
        expect(message.id).toBe(a.self.id);
        break;
      }
    });

    test("a full burst to one device does not disconnect it", async () => {
      const server = await startServer({ store });
      const home = network();
      const a = await Device.connect(server, "A", home);
      const b = await Device.connect(server, "B", home);
      await a.next(); // B joined

      for (let i = 0; i < MESSAGE_BURST; i++) a.signal(b, i);
      for (let i = 0; i < MESSAGE_BURST; i++) {
        expect(await b.next()).toEqual({ type: "signal", from: a.self.id, data: i });
      }
    });

    test("garbage is ignored", async () => {
      const server = await startServer({ store });
      const home = network();
      const a = await Device.connect(server, "A", home);
      for (const raw of ["", "not json", '{"type":"unknown"}', "[1,2]", "null", '{"type":"rename","name":7}', '{"type":"signal","to":7}']) {
        a.socket.send(raw);
      }
      a.socket.send(Buffer.from('{"type":"rename","name":"binary"}'), { binary: true });
      const b = await Device.connect(server, "B", home);
      expect(b.hello.peers).toEqual([a.self]);
      expect(await a.next()).toEqual({ type: "join", peer: b.self });
    });

    test("a device that stops reading is dropped", async () => {
      const server = await startServer({ store });
      const home = network();
      const slow = await Device.connect(server, "Slow", home);
      const watcher = await Device.connect(server, "Watcher", home);
      const senders = await Promise.all(["S1", "S2", "S3", "S4"].map((name) => Device.connect(server, name, home)));

      // The slow device reads nothing more. Messages for it pile up until
      // the server gives up on it; nobody else is held up.
      (slow.socket as WebSocket & { _socket: { pause(): void } })._socket.pause();
      const large = "x".repeat(MAX_MESSAGE_BYTES - 1024);
      for (const sender of senders) {
        for (let i = 0; i < MESSAGE_BURST; i++) sender.signal(slow, large);
      }
      for (;;) {
        const message = await watcher.next();
        if (message.type !== "leave") continue;
        expect(message.id).toBe(slow.self.id);
        break;
      }
    });
  });
});

describe("who may connect", () => {
  test("other sites cannot", async () => {
    const server = await startServer({ env: { ALLOWED_ORIGINS: "https://send.example.com" } });
    expect(await upgradeStatus(server, { Origin: `http://${server.host}` }), "same origin").toBe(101);
    expect(await upgradeStatus(server, {}), "no origin (not a browser)").toBe(101);
    expect(await upgradeStatus(server, { Origin: "https://evil.example" }), "another site").toBe(403);
    expect(await upgradeStatus(server, { Origin: "https://send.example.com" }), "explicitly allowed public origin").toBe(101);
    expect(
      await upgradeStatus(server, { Origin: "https://evil.example", "X-Forwarded-Host": "evil.example" }),
      "forwarded host cannot add an origin",
    ).toBe(403);
  });

  test("without trusted proxies the address headers are never read", async () => {
    const server = await startServer({ env: { TRUSTED_PROXIES: "" } });
    // Both arrive over loopback, so both are on the server's own network
    // whatever they claim.
    const a = await Device.connect(server, "A", "203.0.113.7");
    const b = await Device.connect(server, "B", "198.51.100.9");
    expect(a.hello.network).toBe("local");
    expect(b.hello.peers).toEqual([a.self]);
  });

  test("on Vercel without Redis the server says so instead of using memory", async () => {
    const server = await startServer({ env: { VERCEL: "1" } });
    expect(server.app.hub).toBeUndefined();
    const device = Device.opened(server, "A");
    expect(await device.closed).toBe(4002);
  });
});
