// The connection to the server. It only does discovery (who else is on this
// network) and relays the WebRTC handshake; no file data goes through it.

export type Peer = { id: string; name: string; kind: "desktop" | "phone" | "tablet" };

type ServerMessage =
  | { type: "hello"; self: Peer; peers: Peer[]; network: string; iceServers: string[] }
  | { type: "join" | "update"; peer: Peer }
  | { type: "leave"; id: string }
  | { type: "signal"; from: string; data: unknown };

export type SignalingEvents = {
  /** Connected: the room as it is now. Fires again after every reconnect. */
  onHello(self: Peer, network: string): void;
  /** The list of other devices changed. */
  onPeers(peers: Peer[]): void;
  /** Another device sent handshake data. */
  onSignal(from: Peer, data: unknown): void;
  /** The connection dropped; a reconnect is under way. */
  onOffline(): void;
};

/**
 * The server disconnects a device that sends more than a burst of 120
 * messages and 30 a second after that
 * (apps/server/internal/httpapi/ws.go). Starting many transfers at once can
 * reach that, so this page stays a little below it.
 */
const BURST = 100;
const PER_SECOND = 25;

export class Allowance {
  private left = BURST;
  private at = 0;

  /** Uses up one message. Returns 0, or how many milliseconds to wait first. */
  take(now: number): number {
    this.left = Math.min(BURST, this.left + ((now - this.at) * PER_SECOND) / 1000);
    this.at = now;
    if (this.left < 1) return Math.ceil(((1 - this.left) * 1000) / PER_SECOND);
    this.left--;
    return 0;
  }
}

export class Signaling {
  iceServers: string[] = [];
  private socket?: WebSocket;
  private peers = new Map<string, Peer>();
  private retryDelay = 1000;
  private outgoing: object[] = [];
  private allowance = new Allowance();
  private flushTimer?: ReturnType<typeof setTimeout>;
  /** The page is hidden for good or parked in the back/forward cache. */
  private suspended = false;

  constructor(
    private name: string,
    private kind: Peer["kind"],
    private events: SignalingEvents,
  ) {
    // A page the browser keeps for the back button is frozen but its socket
    // would stay open, and the device would linger in everyone's list.
    window.addEventListener("pagehide", () => {
      this.suspended = true;
      this.socket?.close();
    });
    window.addEventListener("pageshow", () => {
      this.suspended = false;
      this.connect();
    });
    this.connect();
  }

  /** Relays handshake data to another device on this network. */
  signal(to: string, data: unknown): void {
    this.send({ type: "signal", to, data });
  }

  rename(name: string): void {
    this.name = name;
    this.send({ type: "rename", name });
  }

  private send(message: object): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.outgoing.push(message);
    if (this.flushTimer === undefined) this.flush();
  }

  private flush(): void {
    this.flushTimer = undefined;
    while (this.outgoing.length > 0) {
      const wait = this.allowance.take(performance.now());
      if (wait > 0) {
        this.flushTimer = setTimeout(() => this.flush(), wait);
        return;
      }
      this.socket?.send(JSON.stringify(this.outgoing.shift()));
    }
  }

  private connect(): void {
    if (this.suspended || (this.socket && this.socket.readyState !== WebSocket.CLOSED)) return;
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const query = new URLSearchParams({ name: this.name, kind: this.kind });
    const socket = new WebSocket(`${scheme}://${location.host}/api/ws?${query}`);
    this.socket = socket;
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.outgoing = [];
    this.allowance = new Allowance();

    socket.onmessage = (event) => this.handle(JSON.parse(event.data) as ServerMessage);
    socket.onclose = () => {
      if (this.socket !== socket) return; // a newer connection already took over
      this.peers.clear();
      this.events.onOffline(); // first: it was not the others who left
      this.events.onPeers([]);
      // Back off so a server that is down is not hammered by every open tab.
      setTimeout(() => this.connect(), this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, 15000);
    };
  }

  private handle(message: ServerMessage): void {
    switch (message.type) {
      case "hello":
        this.retryDelay = 1000;
        this.iceServers = message.iceServers;
        this.peers = new Map(message.peers.map((p) => [p.id, p]));
        this.events.onHello(message.self, message.network);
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
    }
    this.events.onPeers([...this.peers.values()]);
  }
}
