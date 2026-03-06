// What the browser and the server say to each other on /api/ws. The server
// only does discovery (who else is on this network) and relays the WebRTC
// handshake; no file data goes through it.

export type Kind = "desktop" | "phone" | "tablet";

/** What devices in a room learn about each other. */
export type Peer = { id: string; name: string; kind: Kind };

/** Seconds after which a page that is not being used disconnects; 0 for never. */
export type Rest = { hidden: number; idle: number };

export type ServerMessage =
  /**
   * First message on every connection: this device, and who else is there.
   * `rest` is there where an open connection costs the host. It says after
   * how many seconds a page lets go of its connection: `hidden` once nobody
   * can see the page, `idle` while it is in view but nobody uses it. 0 is never.
   */
  | { type: "hello"; self: Peer; peers: Peer[]; network: string; iceServers: string[]; rest?: Rest }
  | { type: "join" | "update"; peer: Peer }
  | { type: "leave"; id: string }
  | { type: "signal"; from: string; data: unknown }
  /** This connection ends soon: open the next one now, so there is no gap. */
  | { type: "renew" };

export type ClientMessage =
  | { type: "signal"; to: string; data: unknown }
  | { type: "rename"; name: string };

/** Close codes the server uses beyond the standard ones. */
export const CLOSE = {
  /** The connection reached the longest a host lets one live. */
  renew: 4000,
  /** A newer connection of the same device took over. */
  replaced: 4001,
  /** The site runs on Vercel without the Redis store it needs there. */
  notConfigured: 4002,
} as const;
