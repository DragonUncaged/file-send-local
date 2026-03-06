// The server's rules that need no state: which room an address belongs to,
// what a device may call itself, who may connect, and the limits.

import { BlockList, isIP } from "node:net";
import type { Kind, Rest } from "../protocol.ts";

/** One handshake message. A WebRTC offer for a single data channel is a few kilobytes. */
export const MAX_MESSAGE_BYTES = 64 << 10;
/**
 * A handshake is one offer, one answer and a burst of ICE candidates each
 * way; this is far above that and far below a flood.
 */
export const MESSAGES_PER_SECOND = 30;
export const MESSAGE_BURST = 120;
/**
 * How many messages may wait for one device. A device that falls further
 * behind is disconnected rather than left with a stale view of the room; it
 * reconnects and gets a fresh one. It is well above MESSAGE_BURST, so a
 * device spending its whole allowance at once cannot push another one out.
 */
export const OUTBOX_SIZE = 256;
/**
 * Caps the devices on one network. It bounds what a single address can hold
 * open, and a real home or office room stays far below it.
 */
export const MAX_ROOM_PEERS = 32;
const MAX_NAME_LENGTH = 40;

/** An address as 4 bytes (IPv4) or 8 groups (IPv6). */
type Address = number[];

/**
 * Reads one address. IPv4 seen through a dual-stack listener
 * (::ffff:203.0.113.7) counts as IPv4, and a zone (%en0) is dropped.
 */
export function parseAddress(text: string): Address | undefined {
  text = text.trim().replace(/%.*$/, "");
  const version = isIP(text);
  if (version === 4) return text.split(".").map(Number);
  if (version !== 6) return undefined;

  const groups = (part: string): number[] =>
    part === ""
      ? []
      : part.split(":").flatMap((group) => {
          if (!group.includes(".")) return [parseInt(group, 16)];
          const [a, b, c, d] = group.split(".").map(Number) as [number, number, number, number];
          return [(a << 8) | b, (c << 8) | d];
        });
  const [head = "", tail] = text.split("::");
  const start = groups(head);
  const end = tail === undefined ? [] : groups(tail);
  const ip = [...start, ...new Array<number>(8 - start.length - end.length).fill(0), ...end];

  const mapped = ip.slice(0, 5).every((group) => group === 0) && ip[5] === 0xffff;
  return mapped ? [ip[6]! >> 8, ip[6]! & 0xff, ip[7]! >> 8, ip[7]! & 0xff] : ip;
}

/** Like parseAddress, for values some proxies write with a port. */
function parseAddressAndPort(text: string): Address | undefined {
  const withPort = /^\[(.+)\]:\d+$/.exec(text.trim()) ?? /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(text.trim());
  return parseAddress(withPort ? withPort[1]! : text);
}

function formatAddress(ip: Address): string {
  if (ip.length === 4) return ip.join(".");
  // The longest run of zero groups, at least two, is written as "::".
  let best = { start: -1, length: 1 };
  for (let i = 0; i < 8; i++) {
    let length = 0;
    while (ip[i + length] === 0) length++;
    if (length > best.length) best = { start: i, length };
    i += length;
  }
  const hex = (groups: number[]) => groups.map((group) => group.toString(16)).join(":");
  if (best.start < 0) return hex(ip);
  return `${hex(ip.slice(0, best.start))}::${hex(ip.slice(best.start + best.length))}`;
}

/** Loopback, private and link-local addresses reach the server without crossing the internet. */
function isLocal(ip: Address): boolean {
  const [a, b] = ip as [number, number];
  if (ip.length === 4) {
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  const loopback = ip.slice(0, 7).every((group) => group === 0) && ip[7] === 1;
  return loopback || (a & 0xfe00) === 0xfc00 || (a & 0xffc0) === 0xfe80;
}

/**
 * Names the room for a client address. Devices behind one public IPv4
 * address, or in one IPv6 /64, share a network. Local addresses are on the
 * server's own network and share the "local" room, and so does a client
 * whose address is unknown.
 */
export function roomKey(address: string | undefined): string {
  const ip = address === undefined ? undefined : parseAddress(address);
  if (!ip || isLocal(ip)) return "local";
  if (ip.length === 4) return formatAddress(ip);
  return `${formatAddress([...ip.slice(0, 4), 0, 0, 0, 0])}/64`;
}

/** Makes a device-chosen name safe to show to others: printable, single-spaced and short. */
export function cleanName(name: string): string {
  name = name
    .replace(/\s/gu, " ")
    // Control and format characters, unassigned code points, private use and
    // lone surrogates: nothing that is not a visible character.
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
    .split(" ")
    .filter((word) => word !== "")
    .join(" ");
  const characters = Array.from(name);
  if (characters.length > MAX_NAME_LENGTH) name = characters.slice(0, MAX_NAME_LENGTH).join("").trim();
  return name === "" ? "Unnamed device" : name;
}

export function cleanKind(kind: string): Kind {
  return kind === "phone" || kind === "tablet" ? kind : "desktop";
}

/**
 * Whether a page on this origin may open the WebSocket. Browsers send Origin
 * on every WebSocket request, so a page on another site is turned away; a
 * request without one is not from a browser. The request's own Host always
 * counts, and nothing a client can add (X-Forwarded-Host) does.
 */
export function originAllowed(origin: string | undefined, host: string | undefined, allowed: string[]): boolean {
  if (!origin) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (host !== undefined && url.host === host.toLowerCase()) return true;
  return allowed.some((entry) => {
    entry = entry.toLowerCase().replace(/\/$/, "");
    return entry === url.origin || entry === url.host;
  });
}

export type Config = {
  /** Handed to browsers for WebRTC connection setup. */
  iceServers: string[];
  /** After how long a page nobody uses gives up its connection. */
  rest: Rest;
  /** Public origins allowed besides the request's own Host. */
  allowedOrigins: string[];
  /** Reverse proxies whose forwarded header is believed. */
  trustedProxies: BlockList;
  /** The header a trusted proxy puts the client address in. */
  clientIpHeader: string;
};

/**
 * One public STUN server. Devices on one network mostly connect without it;
 * it helps when the network hides local addresses.
 */
const DEFAULT_ICE_SERVERS = "stun:stun.l.google.com:19302";

/** Reads the configuration. Nothing is required: the defaults suit a laptop. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const trustedProxies = new BlockList();
  for (const entry of splitList(env.TRUSTED_PROXIES)) {
    const [address = "", bits, ...rest] = entry.split("/");
    const version = isIP(address);
    const prefix = bits === undefined ? (version === 4 ? 32 : 128) : Number(bits);
    const valid = /^\d*$/.test(bits ?? "") && bits !== "" && Number.isInteger(prefix) && prefix <= (version === 4 ? 32 : 128);
    if (version === 0 || rest.length > 0 || !valid) {
      throw new Error(`TRUSTED_PROXIES: "${entry}" is not an address or a CIDR range`);
    }
    trustedProxies.addSubnet(address, prefix, version === 4 ? "ipv4" : "ipv6");
  }
  // An open connection costs nothing on a server of one's own. On Vercel it
  // keeps a function instance billed, and the free plan has about 180 such
  // hours a month, so a page nobody is using lets go.
  const seconds = (name: string, onVercel: number): number => {
    const value = Number(env[name] || (env.VERCEL ? onVercel : 0));
    if (!(value >= 0 && value < Infinity)) throw new Error(`${name}: "${env[name]}" is not a number of seconds`);
    return value;
  };
  const rest = { hidden: seconds("HIDDEN_DISCONNECT_SECONDS", 30), idle: seconds("IDLE_DISCONNECT_SECONDS", 300) };
  return {
    // Set but empty is a deliberate "none", not a request for the default.
    iceServers: splitList(env.ICE_SERVERS ?? DEFAULT_ICE_SERVERS),
    rest,
    allowedOrigins: splitList(env.ALLOWED_ORIGINS),
    trustedProxies,
    clientIpHeader: (env.CLIENT_IP_HEADER || "X-Forwarded-For").toLowerCase(),
  };
}

function splitList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/**
 * The address of the device behind any trusted reverse proxies, for a
 * server that sees the connection itself. Devices are grouped into rooms by
 * this address, and forwarded headers can be set by anyone, so they are only
 * read when the connection comes from a trusted proxy.
 */
export function clientAddress(
  remote: string | undefined,
  headers: Record<string, string | string[] | undefined>,
  config: Pick<Config, "trustedProxies" | "clientIpHeader">,
): string | undefined {
  const peer = remote === undefined ? undefined : parseAddress(remote);
  if (!peer) return undefined;
  if (!config.trustedProxies.check(formatAddress(peer), peer.length === 4 ? "ipv4" : "ipv6")) return formatAddress(peer);

  const raw = headers[config.clientIpHeader];
  const values = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  // X-Forwarded-For grows by one entry per proxy, so only its last entry was
  // written by the trusted one. Any other header must be exactly one address.
  const last = values.at(-1) ?? "";
  const claimed =
    config.clientIpHeader === "x-forwarded-for"
      ? parseAddressAndPort(last.slice(last.lastIndexOf(",") + 1))
      : values.length === 1
        ? parseAddressAndPort(last)
        : undefined;
  return formatAddress(claimed ?? peer);
}
