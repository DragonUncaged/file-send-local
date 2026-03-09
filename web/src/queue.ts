// Whose turn it is. Everything that goes to one device forms a line and is
// sent one after the other; lines to different devices do not wait for each
// other. What one device sends here forms a line too, though there the other
// side decides on the turns and this side only follows.

import type { Peer } from "./signaling";
import type { Status } from "./transfer";

/** What the queue has to know about a transfer and may tell it to do. */
export interface Item {
  readonly direction: "send" | "receive";
  readonly peer: Peer;
  readonly name: string;
  readonly status: Status;
  readonly finished: boolean;
  /** The other page takes turns too; undefined until it has answered. */
  readonly takesTurns: boolean | undefined;
  /** The two pages have reached each other. */
  readonly connected: boolean;
  /** Ended because the other page could not be reached any more. */
  readonly lost: boolean;
  readonly error: string;
  /** Ask the other device whether it wants this; place is what its line is sorted by. */
  offer(place: number): void;
  /** It is accepted and its turn has come. */
  start(): void;
  /** The other device is gone. */
  lose(): void;
  /** Leave without a word, because another item already says why. */
  vanish(): void;
  /** Change what it says about its end. */
  explain(error: string): void;
}

/** A place in a line, kept while the selection for it is still being read. */
type Slot<T> = { item?: T; order: number; acceptedAt: number };

type Line<T> = {
  peer: Peer;
  sending: boolean;
  slots: Slot<T>[];
  takesTurns: boolean;
  /** Some item of this line has reached the other page. */
  reached: boolean;
  /** Items whose connection broke just now. The first of them speaks for all. */
  lost: { item: T; order: number; error: string }[];
  leaving?: ReturnType<typeof setTimeout>;
};

/**
 * Offers one device has in front of it at a time. The rest stay in the line
 * and follow as answers come in, so nobody is buried in questions.
 */
export const MAX_OFFERS = 8;
/** Answers given in one go arrive over separate connections, so in any order. */
const TOGETHER = 200;
/** One page closing shows up as many lost connections, one after the other. */
const LEAVING = 1000;

export class Queue<T extends Item> {
  private lines = new Map<string, Line<T>>();
  private count = 0;
  /** Null while this page is offline and cannot know who is there. */
  private peers: Peer[] | null = null;

  /** Takes the last place in the line to a device. */
  reserve(peer: Peer): { fill(item: T): void; release(): void } {
    const line = this.line(peer, true);
    const slot: Slot<T> = { order: ++this.count, acceptedAt: 0 };
    line.slots.push(slot);
    return {
      fill: (item) => {
        slot.item = item;
        this.pump(line);
      },
      release: () => {
        line.slots = line.slots.filter((s) => s !== slot);
        this.tidy(line);
      },
    };
  }

  /**
   * Something another device wants to send here. What takes long to read there
   * is offered after what was chosen later, so the offer says its place. A
   * page from before there were turns does not; it has one at a time.
   */
  receive(item: T, place?: number): void {
    const { slots } = this.line(item.peer, false);
    slots.push({ item, order: place ?? ++this.count, acceptedAt: 0 });
    slots.sort((a, b) => a.order - b.order);
  }

  /** The unfinished items of one line, in order. */
  items(peer: Peer, direction: Item["direction"]): T[] {
    return present(this.lines.get(key(peer, direction === "send")));
  }

  /**
   * How many of its line go before this item, or undefined when it does not
   * wait: it is on its turn, or there is nothing else in the line.
   */
  ahead(item: T): number | undefined {
    const items = this.items(item.peer, item.direction);
    if (items.length < 2 || !items.includes(item) || item.status === "transferring") return undefined;
    const accepted = items.filter((i) => i.status === "accepted");
    const running = items.filter((i) => i.status === "transferring");
    if (item.direction === "receive") {
      const before = running.length + accepted.indexOf(item);
      return item.status === "accepted" && before > 0 ? before : undefined;
    }
    const waiting = [...accepted, ...items.filter((i) => i.status !== "transferring" && i.status !== "accepted")];
    return waiting.indexOf(item);
  }

  /** Null while offline. */
  setPeers(peers: Peer[] | null): void {
    this.peers = peers;
    for (const line of this.lines.values()) {
      if (this.gone(line)) this.leave(line);
      else this.pump(line);
    }
  }

  /** To be called whenever an item changed its status or connected. */
  changed(item: T): void {
    const line = this.lines.get(key(item.peer, item.direction === "send"));
    const slot = line?.slots.find((s) => s.item === item);
    if (!line || !slot) return;
    if (item.takesTurns) line.takesTurns = true;
    if (item.connected) line.reached = true;
    if (item.status === "accepted") slot.acceptedAt = performance.now();
    if (item.finished) {
      line.slots = line.slots.filter((s) => s !== slot);
      if (item.lost) this.lost(line, item, slot.order);
    }
    this.pump(line);
  }

  private line(peer: Peer, sending: boolean): Line<T> {
    let line = this.lines.get(key(peer, sending));
    if (!line) {
      line = { peer, sending, slots: [], takesTurns: false, reached: false, lost: [] };
      this.lines.set(key(peer, sending), line);
    }
    return line;
  }

  /** Lets go whatever can go now. */
  private pump(line: Line<T>): void {
    if (line.sending) {
      this.startNext(line);
      this.offerNext(line);
    }
    this.tidy(line);
  }

  private startNext(line: Line<T>): void {
    const items = present(line);
    if (items.some((i) => i.status === "transferring")) return;
    const next = line.slots.find((s) => s.item?.status === "accepted");
    if (!next) return;
    // Somebody who accepts A, B and C at once expects A first, even if the
    // answer for B is here sooner.
    const unanswered = items.slice(0, items.indexOf(next.item!)).some((i) => i.status === "waiting");
    const wait = unanswered ? next.acceptedAt + TOGETHER - performance.now() : 0;
    if (wait > 0) setTimeout(() => this.pump(line), Math.ceil(wait));
    else next.item!.start();
  }

  private offerNext(line: Line<T>): void {
    if (line.leaving || !this.peers || this.gone(line)) return;
    for (const { item, order } of [...line.slots]) {
      if (item?.status !== "queued") continue;
      const open = present(line).filter((i) => i.status !== "queued");
      const unanswered = open.filter((i) => i.status === "connecting" || i.status === "waiting").length;
      // A page from before there were turns sends or saves at once whatever is
      // accepted, so it gets one item at a time.
      if (line.takesTurns ? unanswered >= MAX_OFFERS : open.length > 0) return;
      item.offer(order);
    }
  }

  private gone(line: Line<T>): boolean {
    return this.peers !== null && !this.peers.some((p) => p.id === line.peer.id);
  }

  private lost(line: Line<T>, item: T, order: number): void {
    // The usual case, one item to one device: it says so itself.
    if (line.lost.length === 0 && present(line).length === 0) return;
    line.lost.push({ item, order, error: item.error });
    this.speak(line);
    // Never reached at all, or known to have left: the others would only fail
    // the same way, each after its own long wait.
    if (!line.reached || this.gone(line)) this.end(line, () => true);
    else this.leave(line);
  }

  /** The other device seems to have left. Wait a moment to be sure. */
  private leave(line: Line<T>): void {
    line.leaving ??= setTimeout(() => {
      line.leaving = undefined;
      // The server may lose sight of a device whose direct connections still
      // work. Those go on; only what never got a connection cannot.
      if (this.gone(line)) this.end(line, (item) => line.lost.length > 0 || !item.connected);
      line.lost = [];
      this.pump(line);
    }, LEAVING);
  }

  /** Ends these items of a line, with one message for all of them. */
  private end(line: Line<T>, which: (item: T) => boolean): void {
    const ending = line.slots.filter((s) => s.item && which(s.item));
    line.slots = line.slots.filter((s) => !ending.includes(s));
    for (const { item, order } of ending) {
      if (line.lost.length === 0) item!.lose();
      line.lost.push({ item: item!, order, error: item!.error });
    }
    this.speak(line);
    line.lost = [];
  }

  private speak(line: Line<T>): void {
    const [first, ...others] = line.lost.sort((a, b) => a.order - b.order);
    if (!first || others.length === 0) return;
    for (const { item } of others) item.vanish();
    const names = others.slice(0, 3).map(({ item }) => item.name).join(", ") + (others.length > 3 ? ` and ${others.length - 3} more` : "");
    first.item.explain(`${first.error} Also not ${line.sending ? "sent" : "received"}: ${names}.`);
  }

  private tidy(line: Line<T>): void {
    if (line.slots.length === 0 && !line.leaving) this.lines.delete(key(line.peer, line.sending));
  }
}

function present<T>(line: Line<T> | undefined): T[] {
  return line?.slots.flatMap((s) => s.item ?? []) ?? [];
}

function key(peer: Peer, sending: boolean): string {
  return `${sending ? "to" : "from"} ${peer.id}`;
}
