// Where rooms live. A host may run several server processes and put two
// devices of one network on different ones, so who is in a room, and every
// message from one device to another, goes through a store they share.
//
// A room is a list of members and a stream of events. Every change to the
// list is published on the stream, in the order it happened, to every
// process that has a device in the room. This file holds the contract and
// the single-process store; redis.ts holds the shared one.

import type { Peer } from "../protocol.ts";

/** A device in a room, as registered by one of its connections. */
export type Member = Peer & {
  /** The connection that speaks for the device. A reconnect brings a new one. */
  cid: string;
  /**
   * When to stop believing the entry, in epoch milliseconds. A connection
   * that ends normally removes its entry; this covers the one whose server
   * process died before it could.
   */
  expires: number;
};

export type RoomEvent =
  /** A device joined, was taken over by a newer connection, or was renamed. */
  | { t: "put"; member: Member }
  | { t: "del"; id: string; cid: string }
  | { t: "signal"; from: string; to: string; data: unknown };

export interface Store {
  /** Delivers the room's events from now on. Resolves to a function that stops it. */
  subscribe(room: string, listener: (event: RoomEvent) => void): Promise<() => void>;
  /**
   * Registers a member, replacing an older connection of the same device,
   * and publishes it. Resolves to the other members as they were at that
   * exact point in the room's events, or to undefined when the room already
   * holds `limit` other devices.
   */
  join(room: string, member: Member, limit: number): Promise<Member[] | undefined>;
  /** Stores a changed member and publishes it, unless a newer connection owns the device. */
  update(room: string, member: Member): Promise<void>;
  /** Removes a member and publishes that, unless a newer connection owns the device. */
  leave(room: string, id: string, cid: string): Promise<void>;
  /** Passes handshake data from one member to another. */
  signal(room: string, from: string, to: string, data: unknown): Promise<void>;
  close(): Promise<void>;
  /**
   * Called when the store did not answer a join in time. A store with
   * connections of its own makes them afresh: they may be dead without the
   * process knowing, which happens when a host freezes it between requests.
   */
  reset?(): void;
}

/** Rooms in this process's memory: for one server process, as in local use and tests. */
export class MemoryStore implements Store {
  private rooms = new Map<string, Map<string, Member>>();
  private listeners = new Map<string, Set<(event: RoomEvent) => void>>();

  async subscribe(room: string, listener: (event: RoomEvent) => void): Promise<() => void> {
    const listeners = this.listeners.get(room) ?? new Set();
    this.listeners.set(room, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(room);
    };
  }

  async join(room: string, member: Member, limit: number): Promise<Member[] | undefined> {
    const members = this.rooms.get(room) ?? new Map<string, Member>();
    for (const other of members.values()) {
      if (other.expires <= Date.now()) members.delete(other.id);
    }
    const others = [...members.values()].filter((other) => other.id !== member.id);
    if (others.length >= limit) return undefined;
    members.set(member.id, member);
    this.rooms.set(room, members);
    this.publish(room, { t: "put", member });
    return others;
  }

  async update(room: string, member: Member): Promise<void> {
    const members = this.rooms.get(room);
    if (members?.get(member.id)?.cid !== member.cid) return;
    members.set(member.id, member);
    this.publish(room, { t: "put", member });
  }

  async leave(room: string, id: string, cid: string): Promise<void> {
    const members = this.rooms.get(room);
    if (members?.get(id)?.cid !== cid) return;
    members.delete(id);
    if (members.size === 0) this.rooms.delete(room);
    this.publish(room, { t: "del", id, cid });
  }

  async signal(room: string, from: string, to: string, data: unknown): Promise<void> {
    this.publish(room, { t: "signal", from, to, data });
  }

  async close(): Promise<void> {}

  private publish(room: string, event: RoomEvent): void {
    for (const listener of [...(this.listeners.get(room) ?? [])]) listener(event);
  }
}
