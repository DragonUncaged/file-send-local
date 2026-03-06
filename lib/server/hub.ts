// The connections this server process holds. Each device has one WebSocket;
// the hub joins it to the room of its network, tells it who else is there,
// and passes handshake messages between two devices of one room. It holds no
// files and no room state of its own: rooms live in the store, so two
// devices of one network can be connected to different processes.

import { createHash, randomBytes } from "node:crypto";
import type { RawData, WebSocket } from "ws";
import { CLOSE, type Peer, type Rest, type ServerMessage } from "../protocol.ts";
import { cleanKind, cleanName, MESSAGE_BURST, MESSAGES_PER_SECOND, OUTBOX_SIZE } from "./rules.ts";
import type { Member, RoomEvent, Store } from "./store.ts";

/** How long before its end a connection is told to open its successor. */
const RENEW_NOTICE = 30_000;

export type HubOptions = {
  /** How many devices one room holds. */
  maxRoomPeers: number;
  /** Handed to browsers for WebRTC connection setup. */
  iceServers: string[];
  /** After how long a page nobody uses gives up its connection; absent for never. */
  rest?: Rest;
  /**
   * How long an entry outlives its connection, in milliseconds. A device
   * whose connection was cut at the limit is back within a second or two
   * and takes its entry over; until then the others keep seeing it.
   */
  expiryGrace?: number;
  /**
   * How often each connection is pinged, in milliseconds. That keeps a quiet
   * connection open through proxies with an idle timeout, and finds devices
   * that vanished: one that has not answered by the next ping is removed.
   */
  pingInterval?: number;
  /** How long the store may take to let a device in, in milliseconds. */
  joinTimeout?: number;
  /**
   * How long a connection stays open after the same device's next one took
   * over, in milliseconds. What the device sent on it before it learned of
   * the switch is still passed on in that time.
   */
  handover?: number;
};

/** What the server learned about a device from its upgrade request. */
export type Arrival = {
  room: string;
  name: string;
  kind: string;
  /**
   * A secret the page made up. The device's id is derived from it, so a
   * reconnect that shows it again is the same device to everyone else, and
   * nobody who only knows the id can claim it.
   */
  key?: string | null;
  /** How long the host lets this connection live, in milliseconds. */
  lifetime: number;
};

type Connection = {
  socket: WebSocket;
  room: string;
  member: Member;
  /** Retired: the same device has a newer connection, and this one only passes on what still arrives on it. */
  state: "joining" | "live" | "retired" | "closed";
  /** The room at the moment this connection was registered, once the store answered. */
  snapshot?: Member[];
  /** The room's events have reached the point where this connection was registered. */
  registered: boolean;
  /** Events and messages that arrived while joining, handled once it is live. */
  heldEvents: RoomEvent[];
  heldMessages: { data: RawData; binary: boolean }[];
  /** The other devices, as this one has been told. */
  peers: Map<string, Member>;
  /** Whether the store has an entry that this connection must remove when it ends. */
  entered: boolean;
  /** Ends without removing the entry: a newer connection has it, or the device is expected back. */
  keepEntry: boolean;
  /** Messages handed to the socket that it has not written out yet. */
  queued: number;
  tokens: number;
  refilled: number;
  answeredPing: boolean;
  timers: ReturnType<typeof setTimeout>[];
};

type Room = {
  connections: Set<Connection>;
  /** Resolves, once the room's events are flowing, to the function that stops them. */
  unsubscribe: Promise<() => void>;
};

export class Hub {
  private store: Store;
  private maxRoomPeers: number;
  private iceServers: string[];
  private rest: Rest;
  private expiryGrace: number;
  private pingInterval: number;
  private joinTimeout: number;
  private handover: number;
  private rooms = new Map<string, Room>();
  private sweeper: ReturnType<typeof setInterval>;

  constructor(store: Store, options: HubOptions) {
    this.store = store;
    this.maxRoomPeers = options.maxRoomPeers;
    this.iceServers = options.iceServers;
    this.rest = options.rest ?? { hidden: 0, idle: 0 };
    this.expiryGrace = options.expiryGrace ?? 15_000;
    this.pingInterval = options.pingInterval ?? 25_000;
    this.joinTimeout = options.joinTimeout ?? 10_000;
    this.handover = options.handover ?? 5000;
    this.sweeper = setInterval(() => this.forgetExpired(), this.expiryGrace / 3);
    this.sweeper.unref();
  }

  /** How many connections this process holds. */
  get size(): number {
    let size = 0;
    for (const room of this.rooms.values()) size += room.connections.size;
    return size;
  }

  /** Takes over an accepted WebSocket. Listeners are attached before anything is awaited, so no early message is lost. */
  connect(socket: WebSocket, arrival: Arrival): void {
    const id = arrival.key
      ? createHash("sha256").update(arrival.key).digest("hex").slice(0, 32)
      : randomBytes(16).toString("hex");
    const conn: Connection = {
      socket,
      room: arrival.room,
      member: {
        id,
        name: cleanName(arrival.name),
        kind: cleanKind(arrival.kind),
        cid: randomBytes(8).toString("hex"),
        expires: Date.now() + arrival.lifetime + this.expiryGrace,
      },
      state: "joining",
      registered: false,
      heldEvents: [],
      heldMessages: [],
      peers: new Map(),
      entered: false,
      keepEntry: false,
      queued: 0,
      tokens: MESSAGE_BURST,
      refilled: Date.now(),
      answeredPing: true,
      timers: [],
    };

    socket.on("message", (data, binary) => this.receive(conn, data, binary));
    socket.on("pong", () => (conn.answeredPing = true));
    socket.on("close", () => this.closed(conn));
    // ws reports a protocol violation, such as an oversized message, here
    // and then closes the connection with the matching status by itself.
    socket.on("error", () => {});

    conn.timers.push(
      setInterval(() => {
        if (!conn.answeredPing) {
          socket.terminate(); // the device is gone, so its entry goes too
          return this.closed(conn);
        }
        conn.answeredPing = false;
        socket.ping();
      }, this.pingInterval),
      setTimeout(() => this.send(conn, { type: "renew" }), Math.max(arrival.lifetime - RENEW_NOTICE, arrival.lifetime / 2)),
      // The host would cut the connection at its limit without a word.
      // Ending it here first is the same to the device, and tidier.
      setTimeout(() => this.drop(conn, CLOSE.renew, "connection lifetime reached", true), arrival.lifetime),
      // The store lets a device in within milliseconds. If it has not by
      // now, the device is turned away to try again rather than left waiting.
      setTimeout(() => {
        if (conn.state !== "joining") return;
        this.store.reset?.();
        this.drop(conn, 1011, "the room store did not answer");
      }, this.joinTimeout),
    );

    void this.join(conn);
  }

  /**
   * Cuts every connection without a close frame, the way a server process
   * that died would. The entries stay: the devices reconnect and take them
   * over. Used when events may have been missed, and to rehearse the cut.
   */
  cutAll(): void {
    for (const room of [...this.rooms.values()]) {
      for (const conn of [...room.connections]) {
        conn.keepEntry = true;
        conn.socket.terminate();
        this.closed(conn);
      }
    }
  }

  async close(): Promise<void> {
    clearInterval(this.sweeper);
    this.cutAll();
    await this.store.close();
  }

  // --- joining and leaving ----------------------------------------------

  private async join(conn: Connection): Promise<void> {
    let room = this.rooms.get(conn.room);
    if (!room) {
      room = { connections: new Set(), unsubscribe: this.store.subscribe(conn.room, (event) => this.dispatch(conn.room, event)) };
      this.rooms.set(conn.room, room);
    }
    room.connections.add(conn);

    try {
      await room.unsubscribe;
      if (conn.state === "closed") return;
      const snapshot = await this.store.join(conn.room, conn.member, this.maxRoomPeers);
      if (!snapshot) return this.drop(conn, 1013, "too many devices on this network");
      conn.entered = true;
      conn.snapshot = snapshot;
      this.goLive(conn);
      this.leave(conn); // only if the connection ended while the store was answering
    } catch {
      this.drop(conn, 1011, "the room store is unavailable");
    }
  }

  /**
   * A joining connection goes live once two things are in: the snapshot of
   * the room, and its own registration coming back on the room's events.
   * The snapshot is the room at exactly that point of the events, so every
   * event before it is already in the snapshot, or was meant for the
   * connection this one replaces, and every event after it is news.
   */
  private goLive(conn: Connection): void {
    if (conn.state !== "joining" || !conn.snapshot || !conn.registered) return;
    conn.state = "live";
    for (const member of conn.snapshot) conn.peers.set(member.id, member);
    this.send(conn, {
      type: "hello",
      self: peerOf(conn.member),
      peers: conn.snapshot.map(peerOf),
      network: conn.room,
      iceServers: this.iceServers,
      ...(this.rest.hidden > 0 || this.rest.idle > 0 ? { rest: this.rest } : {}),
    });
    for (const event of conn.heldEvents.splice(0)) this.apply(conn, event);
    for (const { data, binary } of conn.heldMessages.splice(0)) this.handle(conn, data, binary);
  }

  /**
   * The same device has a newer connection, which is told everything from
   * here on. The device cannot know yet, and may still be sending on this
   * one, so its messages are passed on until it closes this connection, or
   * for a few seconds if it never does.
   */
  private retire(conn: Connection): void {
    conn.state = "retired";
    conn.keepEntry = true; // the entry belongs to the newer connection now
    conn.timers.push(setTimeout(() => this.drop(conn, CLOSE.replaced, "replaced by a newer connection"), this.handover));
  }

  /** Ends a connection with a close frame. */
  private drop(conn: Connection, code: number, reason: string, keepEntry = false): void {
    conn.keepEntry ||= keepEntry;
    conn.socket.close(code, reason);
    this.closed(conn);
  }

  private closed(conn: Connection): void {
    if (conn.state === "closed") return;
    conn.state = "closed";
    for (const timer of conn.timers) clearTimeout(timer);

    const room = this.rooms.get(conn.room);
    room?.connections.delete(conn);
    if (room?.connections.size === 0) {
      this.rooms.delete(conn.room);
      room.unsubscribe.then((unsubscribe) => unsubscribe(), () => {});
    }
    this.leave(conn);
  }

  /** Removes the entry of a connection that ended, unless it is to be kept. */
  private leave(conn: Connection): void {
    if (conn.state !== "closed" || !conn.entered || conn.keepEntry) return;
    conn.entered = false;
    this.store.leave(conn.room, conn.member.id, conn.member.cid).catch(() => {});
  }

  // --- the room's events -------------------------------------------------

  private dispatch(name: string, event: RoomEvent): void {
    for (const conn of [...(this.rooms.get(name)?.connections ?? [])]) {
      if (conn.state === "live") this.apply(conn, event);
      else if (conn.state !== "joining") continue;
      else if (conn.registered) conn.heldEvents.push(event);
      else if (event.t === "put" && event.member.cid === conn.member.cid) {
        conn.registered = true;
        this.goLive(conn);
      }
    }
  }

  private apply(conn: Connection, event: RoomEvent): void {
    if (conn.state !== "live") return;
    switch (event.t) {
      case "put": {
        const { member } = event;
        if (member.id === conn.member.id) {
          if (member.cid !== conn.member.cid) this.retire(conn);
          return;
        }
        const known = conn.peers.get(member.id);
        conn.peers.set(member.id, member);
        if (!known) this.send(conn, { type: "join", peer: peerOf(member) });
        else if (known.name !== member.name || known.kind !== member.kind) this.send(conn, { type: "update", peer: peerOf(member) });
        return;
      }
      case "del":
        // A removal by a connection that has since been replaced is stale.
        if (conn.peers.get(event.id)?.cid !== event.cid) return;
        conn.peers.delete(event.id);
        this.send(conn, { type: "leave", id: event.id });
        return;
      case "signal":
        if (event.to === conn.member.id) this.send(conn, { type: "signal", from: event.from, data: event.data });
    }
  }

  /** Stops showing devices whose connection ended without a goodbye and that did not come back. */
  private forgetExpired(): void {
    const now = Date.now();
    for (const room of this.rooms.values()) {
      for (const conn of room.connections) {
        for (const member of conn.peers.values()) {
          if (member.expires > now) continue;
          conn.peers.delete(member.id);
          this.send(conn, { type: "leave", id: member.id });
        }
      }
    }
  }

  // --- messages from the device -----------------------------------------

  private receive(conn: Connection, data: RawData, binary: boolean): void {
    if (conn.state === "closed") return;
    const now = Date.now();
    conn.tokens = Math.min(MESSAGE_BURST, conn.tokens + ((now - conn.refilled) / 1000) * MESSAGES_PER_SECOND);
    conn.refilled = now;
    if (conn.tokens < 1) return this.drop(conn, 1008, "too many messages");
    conn.tokens--;

    if (conn.state === "joining") conn.heldMessages.push({ data, binary });
    else this.handle(conn, data, binary);
  }

  private handle(conn: Connection, data: RawData, binary: boolean): void {
    if ((conn.state !== "live" && conn.state !== "retired") || binary) return;
    let message: { type?: unknown; to?: unknown; name?: unknown; data?: unknown } | null;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (typeof message !== "object" || message === null) return;

    let sent: Promise<void> | undefined;
    if (message.type === "signal" && typeof message.to === "string") {
      // Rooms are the privacy boundary: a device can only reach one it has
      // been told about, and the store delivers within the room only.
      if (conn.peers.has(message.to)) sent = this.store.signal(conn.room, conn.member.id, message.to, message.data);
    } else if (message.type === "rename" && typeof message.name === "string" && conn.state === "live") {
      const name = cleanName(message.name);
      if (name === conn.member.name) return; // nothing changed, so there is nothing to tell the room
      conn.member = { ...conn.member, name };
      sent = this.store.update(conn.room, conn.member);
    }
    sent?.catch(() => this.drop(conn, 1011, "the room store is unavailable"));
  }

  /**
   * Queues a message without waiting: one stalled connection must not hold
   * up the room, so a device with a full queue is dropped.
   */
  private send(conn: Connection, message: ServerMessage): void {
    if (conn.state !== "live") return;
    if (conn.queued >= OUTBOX_SIZE) {
      // It cannot be told why: a close frame would wait behind all the rest.
      conn.socket.terminate();
      return this.closed(conn);
    }
    conn.queued++;
    conn.socket.send(JSON.stringify(message), () => conn.queued--);
  }
}

function peerOf({ id, name, kind }: Member): Peer {
  return { id, name, kind };
}
