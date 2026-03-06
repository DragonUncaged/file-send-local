// The connection to the server. It only does discovery (who else is on this
// network) and relays the WebRTC handshake; no file data goes through it.
//
// A host may end any connection after a few minutes (Vercel does, at five).
// That must go unnoticed, so this device keeps one identity across
// connections, and when the server announces the end it opens the next
// connection before the current one is gone. The old one is left for the
// server to close, so that what was on its way still arrives. Should a
// connection drop unannounced, the list of devices stays up while a new one
// is made.
//
// Where an open connection costs the host money, the server also says how
// long a page nobody uses may stay connected. After that the page rests: it
// leaves the network until someone comes back to it. It never does so while
// a transfer is being set up or a send waits for an answer.

import { CLOSE, type Kind, type Peer, type ServerMessage } from "../protocol";

export type { Peer };

export type SignalingEvents = {
  /** Connected: the room as it is now. Fires again after every reconnect. */
  onHello(self: Peer, network: string): void;
  /** The list of other devices changed. */
  onPeers(peers: Peer[]): void;
  /** Another device sent handshake data. */
  onSignal(from: Peer, data: unknown): void;
  /** No connection, and none came back quickly. With a reason when the server gave one. */
  onOffline(reason?: string): void;
  /** Disconnected because the page sat in view unused. The next hello ends it. */
  onPaused(): void;
};

/** How long a lost connection may take to come back before the page says so. */
const OFFLINE_AFTER = 4000;
/** Handshake messages kept while there is no connection to send them on. */
const MAX_WAITING = 64;
/** How often a page that is due to rest, but whose connection is needed, looks again. */
const LOOK_AGAIN = 2000;
/** What counts as someone using the page. */
const USE = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "focus"];

export class Signaling {
  iceServers: string[] = [];
  /** Whether the connection is needed right now: a transfer is being set up, or a send waits for an answer. */
  busy: () => boolean = () => false;
  /** The connection in use: the last one the server said hello on. */
  private socket?: WebSocket;
  /** A connection being opened, to take over from the one in use or to replace a lost one. */
  private opening?: WebSocket;
  /** The connection before the one in use, until the server closes it. Handshake data still on its way arrives here. */
  private leaving?: WebSocket;
  /** Proves on every connection that this is still the same device. Never leaves this page and the server. */
  private key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  private peers = new Map<string, Peer>();
  private waiting: object[] = [];
  private retryDelay = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private offlineTimer?: ReturnType<typeof setTimeout>;
  /** The page is hidden for good or parked in the back/forward cache. */
  private suspended = false;
  /** How long an unused page stays connected, in milliseconds, out of view and in view; 0 for as long as it likes. */
  private rest = { hidden: 0, idle: 0 };
  private restTimer?: ReturnType<typeof setTimeout>;
  /** When the page went out of view, and when it was last used. */
  private hiddenAt = Date.now();
  private usedAt = Date.now();
  /** Disconnected because nobody is using the page; it comes back when someone does. */
  private resting = false;

  constructor(
    private name: string,
    private kind: Kind,
    private events: SignalingEvents,
  ) {
    window.addEventListener("pagehide", this.suspend);
    window.addEventListener("pageshow", this.resume);
    document.addEventListener("visibilitychange", this.visibility);
    for (const type of USE) window.addEventListener(type, this.used, { passive: true });
    this.connect();
  }

  /** Relays handshake data to another device on this network. */
  signal(to: string, data: unknown): void {
    const message = { type: "signal", to, data };
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
    else if (this.waiting.length < MAX_WAITING) this.waiting.push(message);
  }

  rename(name: string): void {
    this.name = name; // also given to every new connection
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: "rename", name }));
  }

  /** Ends the connection for good. */
  close(): void {
    window.removeEventListener("pagehide", this.suspend);
    window.removeEventListener("pageshow", this.resume);
    document.removeEventListener("visibilitychange", this.visibility);
    for (const type of USE) window.removeEventListener(type, this.used);
    clearTimeout(this.restTimer);
    this.suspend();
  }

  // A page the browser keeps for the back button is frozen but its socket
  // would stay open, and the device would linger in everyone's list.
  private suspend = (): void => {
    this.disconnect();
    this.offline();
  };

  private resume = (): void => {
    this.suspended = this.resting = false;
    this.connect();
  };

  private disconnect(): void {
    this.suspended = true;
    clearTimeout(this.retryTimer);
    const sockets = [this.socket, this.opening, this.leaving];
    this.socket = this.opening = this.leaving = undefined;
    for (const socket of sockets) socket?.close();
  }

  private visibility = (): void => {
    this.hiddenAt = this.usedAt = Date.now(); // coming back into view is a use
    if (!document.hidden) this.wake();
    this.restWhenUnused();
  };

  private used = (): void => {
    this.usedAt = Date.now();
    if (!document.hidden) this.wake();
  };

  /** Ends a rest. The list shown is the one from before; it is replaced as soon as the server answers. */
  private wake(): void {
    if (!this.resting) return;
    this.offlineTimer ??= setTimeout(() => this.offline(), OFFLINE_AFTER);
    this.resume();
  }

  /**
   * Disconnects once the page has been out of view, or in view but unused,
   * for as long as the server allows, and waits for that moment until then.
   */
  private restWhenUnused = (): void => {
    clearTimeout(this.restTimer);
    this.restTimer = undefined;
    const allowed = document.hidden ? this.rest.hidden : this.rest.idle;
    if (allowed === 0 || this.suspended) return;
    const left = (document.hidden ? this.hiddenAt : this.usedAt) + allowed - Date.now();
    if (left > 0 || this.busy()) {
      this.restTimer = setTimeout(this.restWhenUnused, left > 0 ? left : LOOK_AGAIN);
      return;
    }
    this.resting = true;
    this.disconnect();
    // Out of view there is nobody to tell.
    if (!document.hidden) this.events.onPaused();
  };

  private connect(): void {
    if (this.suspended || this.opening) return;
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const query = new URLSearchParams({ name: this.name, kind: this.kind, key: this.key });
    const socket = new WebSocket(`${scheme}://${location.host}/api/ws?${query}`);
    this.opening = socket;
    let helloAt = 0;

    socket.onmessage = (event) => {
      const message = JSON.parse(event.data) as ServerMessage;
      if (message.type === "hello" && this.opening === socket) {
        // The server now sends everything here, so this connection takes
        // over. It sent nothing more on the one before, and closes it soon.
        this.leaving?.close();
        this.leaving = this.socket;
        this.socket = socket;
        this.opening = undefined;
        helloAt = Date.now();
      }
      if (this.socket === socket || (this.leaving === socket && message.type === "signal")) this.handle(message);
    };
    socket.onclose = (event) => {
      if (this.opening === socket) this.opening = undefined;
      else if (this.socket === socket) this.socket = undefined;
      else {
        if (this.leaving === socket) this.leaving = undefined;
        return; // replaced by a newer connection, as planned
      }
      if (this.suspended) return;

      if (!this.socket) {
        // The devices stay listed while a reconnect is tried; only a
        // connection that stays away is worth telling the user about.
        const reason = event.code === CLOSE.notConfigured ? "This site is not set up yet: Redis is not configured on the server." : undefined;
        if (reason) this.offline(reason);
        else this.offlineTimer ??= setTimeout(() => this.offline(), OFFLINE_AFTER);
      }
      // A connection that worked is replaced at once. Otherwise back off, so
      // a server that is down is not hammered by every open tab.
      if (helloAt > 0 && Date.now() - helloAt > 2000) this.retryDelay = 0;
      clearTimeout(this.retryTimer);
      if (this.retryDelay === 0) this.connect();
      else this.retryTimer = setTimeout(() => this.connect(), this.retryDelay);
      this.retryDelay = Math.min(Math.max(this.retryDelay * 2, 1000), 15000);
    };
  }

  private offline(reason?: string): void {
    clearTimeout(this.offlineTimer);
    this.offlineTimer = undefined;
    this.peers.clear();
    this.waiting = [];
    this.events.onPeers([]);
    this.events.onOffline(reason);
  }

  private handle(message: ServerMessage): void {
    switch (message.type) {
      case "hello":
        clearTimeout(this.offlineTimer);
        this.offlineTimer = undefined;
        this.iceServers = message.iceServers;
        this.rest = { hidden: (message.rest?.hidden ?? 0) * 1000, idle: (message.rest?.idle ?? 0) * 1000 };
        if (!this.restTimer) this.restWhenUnused();
        this.peers = new Map(message.peers.map((p) => [p.id, p]));
        this.events.onHello(message.self, message.network);
        for (const waiting of this.waiting.splice(0)) this.socket!.send(JSON.stringify(waiting));
        break;
      case "join":
      case "update":
        this.peers.set(message.peer.id, message.peer);
        break;
      case "leave":
        this.peers.delete(message.id);
        break;
      case "signal": {
        const from = this.peers.get(message.from);
        if (from) this.events.onSignal(from, message.data);
        return;
      }
      case "renew":
        this.connect();
        return;
    }
    this.events.onPeers([...this.peers.values()]);
  }
}
