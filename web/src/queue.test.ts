import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MAX_OFFERS, Queue, type Item } from "./queue";
import type { Peer } from "./signaling";
import type { Status } from "./transfer";

const ben: Peer = { id: "1", name: "Ben", kind: "phone" };
const anna: Peer = { id: "2", name: "Anna", kind: "desktop" };

class Fake implements Item {
  direction: Item["direction"] = "send";
  status: Status = "queued";
  takesTurns: boolean | undefined;
  connected = false;
  lost = false;
  error = "";
  place?: number;

  constructor(private queue: Queue<Fake>, readonly name: string, readonly peer: Peer, private turns: boolean) {}

  get finished(): boolean {
    return ["done", "declined", "cancelled", "failed", "removed"].includes(this.status);
  }
  to(status: Status): void {
    this.status = status;
    this.queue.changed(this);
  }
  offer(place: number): void {
    this.place = place;
    this.to("connecting");
  }
  /** The other page has answered the handshake and shows the offer. */
  reach(): void {
    this.takesTurns = this.turns;
    this.connected = true;
    this.to("waiting");
  }
  start(): void {
    this.to("transferring");
  }
  lose(error = `${this.peer.name} disconnected.`): void {
    this.lost = true;
    this.error = error;
    this.to("failed");
  }
  vanish(): void {
    this.status = "removed";
  }
  explain(error: string): void {
    this.error = error;
  }
}

let queue: Queue<Fake>;
beforeEach(() => {
  vi.useFakeTimers();
  queue = new Queue();
  queue.setPeers([ben, anna]);
});
afterEach(() => {
  vi.useRealTimers();
});

function add(name: string, peer = ben, turns = true): Fake {
  const item = new Fake(queue, name, peer, turns);
  queue.reserve(peer).fill(item);
  return item;
}

/** Offers these to one device and lets it see them all. */
function offered(names: string, peer = ben): Fake[] {
  const items = [...names].map((name) => add(name, peer));
  for (const item of items) item.reach();
  return items;
}

const statuses = (items: Fake[]) => items.map((i) => i.status);

describe("turns", () => {
  test("one after the other, in order", () => {
    const items = offered("ABC");
    for (const item of items) item.to("accepted");
    expect(statuses(items)).toEqual(["transferring", "accepted", "accepted"]);
    items[0]!.to("done");
    expect(statuses(items)).toEqual(["done", "transferring", "accepted"]);
    items[1]!.to("done");
    expect(statuses(items)).toEqual(["done", "done", "transferring"]);
  });

  test("in order even when the answers to all of them arrive in another", () => {
    const [a, b, c] = offered("ABC") as [Fake, Fake, Fake];
    c.to("accepted");
    b.to("accepted");
    expect(statuses([a, b, c])).toEqual(["waiting", "accepted", "accepted"]);
    a.to("accepted");
    expect(statuses([a, b, c])).toEqual(["transferring", "accepted", "accepted"]);
  });

  test("an unanswered item does not block an accepted one", () => {
    const [a, b] = offered("AB") as [Fake, Fake];
    b.to("accepted");
    vi.advanceTimersByTime(200);
    expect(statuses([a, b])).toEqual(["waiting", "transferring"]);
    a.to("accepted");
    expect(a.status).toBe("accepted");
    b.to("done");
    expect(a.status).toBe("transferring");
  });

  test.each<Status>(["failed", "declined", "cancelled", "removed"])("the next one starts when one is %s", (status) => {
    const [a, b] = offered("AB") as [Fake, Fake];
    a.to("accepted");
    b.to("accepted");
    a.to(status);
    expect(b.status).toBe("transferring");
  });

  test("devices do not wait for each other", () => {
    const [a] = offered("A") as [Fake];
    const [b] = offered("B", anna) as [Fake];
    a.to("accepted");
    b.to("accepted");
    expect(statuses([a, b])).toEqual(["transferring", "transferring"]);
  });

  test("a selection that is still read keeps its place and holds nobody up", () => {
    const place = queue.reserve(ben);
    const [b, c] = offered("BC") as [Fake, Fake];
    b.to("accepted");
    c.to("accepted");
    expect(b.status).toBe("transferring");
    const a = new Fake(queue, "A", ben, true);
    place.fill(a);
    a.reach();
    a.to("accepted");
    expect(queue.items(ben, "send")).toEqual([a, b, c]);
    b.to("done");
    expect(statuses([a, c])).toEqual(["transferring", "accepted"]);
  });
});

describe("offers", () => {
  test("all are made at once, up to the limit, and the rest follow the answers", () => {
    const items = Array.from({ length: MAX_OFFERS + 2 }, (_, i) => add(String(i)));
    const open = () => items.filter((i) => i.status !== "queued").length;
    expect(open()).toBe(1); // until it is known that the other page takes turns
    items[0]!.reach();
    expect(open()).toBe(MAX_OFFERS);
    items[3]!.to("declined");
    expect(open()).toBe(MAX_OFFERS + 1);
    items[1]!.reach();
    items[1]!.to("accepted");
    expect(open()).toBe(MAX_OFFERS + 2);
  });

  test("a page from before there were turns gets one at a time", () => {
    const a = add("A", ben, false);
    const b = add("B", ben, false);
    a.reach();
    a.to("accepted");
    expect(statuses([a, b])).toEqual(["transferring", "queued"]);
    a.to("done");
    expect(b.status).toBe("connecting");
  });

  test("none are made while this page is offline, and none are lost", () => {
    queue.setPeers(null);
    const a = add("A");
    vi.advanceTimersByTime(5000);
    expect(a.status).toBe("queued");
    queue.setPeers([ben]);
    expect(a.status).toBe("connecting");
  });
});

describe("places", () => {
  test("the other device keeps the order in which things were chosen, not the one they arrive in", () => {
    const [a] = offered("A") as [Fake];
    const slow = queue.reserve(ben); // still being read
    const c = add("C");
    const b = new Fake(queue, "B", ben, true);
    slow.fill(b);
    expect(queue.items(ben, "send")).toEqual([a, b, c]);

    const there = new Queue<Fake>();
    for (const { name, place } of [a, c, b]) {
      there.receive(Object.assign(new Fake(there, name, anna, true), { direction: "receive" }), place);
    }
    expect(there.items(anna, "receive").map((i) => i.name)).toEqual(["A", "B", "C"]);
  });

  test("a lone item has none", () => {
    const [a] = offered("A") as [Fake];
    expect(queue.ahead(a)).toBeUndefined();
    offered("B", anna);
    expect(queue.ahead(a)).toBeUndefined();
  });

  test("count what goes first: accepted before unanswered", () => {
    const [a, b, c, d] = offered("ABCD") as [Fake, Fake, Fake, Fake];
    expect([a, b, c, d].map((i) => queue.ahead(i))).toEqual([0, 1, 2, 3]);
    a.to("accepted");
    c.to("accepted");
    expect([a, b, c, d].map((i) => queue.ahead(i))).toEqual([undefined, 1, 0, 2]);
    b.to("removed");
    expect(queue.ahead(b)).toBeUndefined();
    c.to("removed");
    expect(queue.ahead(d)).toBe(0);
    a.to("done");
    expect(queue.ahead(d)).toBeUndefined();
  });

  test("on the receiving side only an accepted item waits for its turn", () => {
    const items = [..."AB"].map((name) => {
      const item = Object.assign(new Fake(queue, name, ben, true), { direction: "receive", status: "offered" });
      queue.receive(item);
      return item;
    }) as [Fake, Fake];
    expect(items.map((i) => queue.ahead(i))).toEqual([undefined, undefined]);
    items[1].to("accepted");
    expect(queue.ahead(items[1])).toBeUndefined();
    items[0].to("accepted");
    expect(queue.ahead(items[1])).toBe(1);
  });
});

describe("a device that leaves", () => {
  test("ends its whole line with one message; other lines go on", () => {
    const [a, b, c] = offered("ABC") as [Fake, Fake, Fake];
    const [other] = offered("X", anna) as [Fake];
    a.to("accepted");
    other.to("accepted");
    a.lose();
    b.lose();
    queue.setPeers([anna]);
    vi.advanceTimersByTime(1000);
    expect(statuses([a, b, c])).toEqual(["failed", "removed", "removed"]);
    expect(a.error).toBe("Ben disconnected. Also not sent: B, C.");
    expect(queue.items(ben, "send")).toEqual([]);
    expect(other.status).toBe("transferring");
  });

  test("the first in the line speaks, whichever connection breaks first", () => {
    const [a, b] = offered("AB") as [Fake, Fake];
    a.to("accepted");
    b.to("accepted");
    b.lose();
    a.lose();
    expect(statuses([a, b])).toEqual(["failed", "removed"]);
    expect(a.error).toBe("Ben disconnected. Also not sent: B.");
  });

  test("names only a few of many", () => {
    const items = offered("ABCDEF");
    queue.setPeers([anna]);
    for (const item of items) item.lose();
    vi.advanceTimersByTime(1000);
    expect(items[0]!.error).toBe("Ben disconnected. Also not sent: B, C, D and 2 more.");
  });

  test("ends what was never offered, and leaves a connection that still works", () => {
    const items = Array.from({ length: MAX_OFFERS + 2 }, (_, i) => add(String(i)));
    for (const item of items.slice(0, MAX_OFFERS)) item.reach();
    items[0]!.to("accepted"); // makes room for one more, which is never reached
    queue.setPeers([anna]);
    vi.advanceTimersByTime(1000);
    expect(statuses(items)).toEqual(["transferring", ...Array<string>(MAX_OFFERS - 1).fill("waiting"), "failed", "removed"]);
    expect(items[8]!.error).toBe("Ben disconnected. Also not sent: 9.");
  });

  test("a lost connection to a device that is still there costs only that item", () => {
    const [a, b] = offered("AB") as [Fake, Fake];
    a.to("accepted");
    b.to("accepted");
    a.lose();
    expect(b.status).toBe("transferring");
    vi.advanceTimersByTime(1000);
    b.lose();
    expect([a.error, b.error]).toEqual(["Ben disconnected.", "Ben disconnected."]);
  });

  test("a device that was never reached fails once, not once for each item", () => {
    const [a, b] = [add("A"), add("B")];
    a.lose("Could not start a transfer with Ben.");
    expect(a.error).toBe("Could not start a transfer with Ben. Also not sent: B.");
    expect(b.status).toBe("removed");
  });
});
