import { describe, expect, test } from "vitest";
import { cleanKind, cleanName, clientAddress, loadConfig, originAllowed, roomKey } from "./rules.ts";

test("devices are grouped by public IPv4 address or IPv6 /64, and local addresses share one room", () => {
  const cases: [string | undefined, string][] = [
    ["203.0.113.7", "203.0.113.7"],
    ["::ffff:203.0.113.7", "203.0.113.7"], // IPv4 seen through a dual-stack listener
    ["2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:db8:1:2::/64"],
    ["2001:db8:1:2::1", "2001:db8:1:2::/64"],
    ["2001:db8:1:3::1", "2001:db8:1:3::/64"],
    ["2001:db8::1", "2001:db8::/64"],
    ["2001:0:0:1::1", "2001:0:0:1::/64"],
    ["127.0.0.1", "local"],
    ["::1", "local"],
    ["192.168.1.20", "local"],
    ["10.4.5.6", "local"],
    ["172.20.0.3", "local"],
    ["::ffff:192.168.1.20", "local"],
    ["fd12:3456::1", "local"],
    ["fe80::1%en0", "local"],
    ["169.254.10.1", "local"],
    ["not an address", "local"],
    [undefined, "local"],
  ];
  for (const [address, want] of cases) expect(roomKey(address), String(address)).toBe(want);
});

test("names and kinds are cleaned", () => {
  const names: [string, string][] = [
    ["Laptop", "Laptop"],
    ["  spaced \t out\n", "spaced out"],
    ["", "Unnamed device"],
    ["\x00\x1b[31m", "[31m"],
    ["\u202eevil", "evil"], // direction override is not printable
    ["é".repeat(60), "é".repeat(40)],
    ["😀".repeat(60), "😀".repeat(40)], // counted in characters, not UTF-16 units
    ["a".repeat(39) + " b", "a".repeat(39)], // no trailing space after the cut
  ];
  for (const [name, want] of names) expect(cleanName(name), JSON.stringify(name)).toBe(want);

  const kinds: [string, string][] = [["phone", "phone"], ["tablet", "tablet"], ["desktop", "desktop"], ["", "desktop"], ["<b>", "desktop"]];
  for (const [kind, want] of kinds) expect(cleanKind(kind)).toBe(want);
});

describe("configuration", () => {
  test("defaults", () => {
    const config = loadConfig({});
    expect(config.clientIpHeader).toBe("x-forwarded-for");
    expect(config.iceServers).toEqual(["stun:stun.l.google.com:19302"]);
    expect(config.rest).toEqual({ hidden: 0, idle: 0 });
    expect(config.allowedOrigins).toEqual([]);
    expect(config.trustedProxies.rules).toEqual([]);
  });

  test("overrides", () => {
    const config = loadConfig({
      CLIENT_IP_HEADER: "Fly-Client-IP",
      TRUSTED_PROXIES: " 10.0.0.7 , 2001:db8::/32,0.0.0.0/0 ",
      ICE_SERVERS: "stun:a.example:3478, stun:b.example:3478",
      ALLOWED_ORIGINS: "https://send.example.com",
    });
    expect(config.clientIpHeader).toBe("fly-client-ip");
    expect(config.trustedProxies.check("10.0.0.7")).toBe(true);
    expect(config.trustedProxies.check("2001:db8:5::1", "ipv6")).toBe(true);
    expect(config.trustedProxies.check("2001:db9::1", "ipv6")).toBe(false);
    expect(config.trustedProxies.check("198.51.100.9")).toBe(true); // 0.0.0.0/0
    expect(config.iceServers).toEqual(["stun:a.example:3478", "stun:b.example:3478"]);
    expect(config.allowedOrigins).toEqual(["https://send.example.com"]);
  });

  test("empty lists mean none", () => {
    const config = loadConfig({ TRUSTED_PROXIES: "", ICE_SERVERS: "" });
    expect(config.trustedProxies.rules).toEqual([]);
    expect(config.iceServers).toEqual([]);
  });

  test("unused pages let go on Vercel, and never elsewhere, unless told otherwise", () => {
    expect(loadConfig({ VERCEL: "1" }).rest).toEqual({ hidden: 30, idle: 300 });
    expect(loadConfig({ VERCEL: "1", IDLE_DISCONNECT_SECONDS: "0" }).rest).toEqual({ hidden: 30, idle: 0 });
    expect(loadConfig({ VERCEL: "1", HIDDEN_DISCONNECT_SECONDS: "0" }).rest).toEqual({ hidden: 0, idle: 300 });
    expect(loadConfig({ IDLE_DISCONNECT_SECONDS: "90", HIDDEN_DISCONNECT_SECONDS: "5" }).rest).toEqual({ hidden: 5, idle: 90 });
    for (const name of ["IDLE_DISCONNECT_SECONDS", "HIDDEN_DISCONNECT_SECONDS"]) {
      for (const value of ["soon", "-1", "Infinity"]) expect(() => loadConfig({ [name]: value }), value).toThrow(name);
    }
  });

  test("bad trusted proxies are rejected", () => {
    for (const value of ["proxy.example.com", "10.0.0.0/33", "10.0.0.0/x", "10.0.0.0/", "10.0.0.0/8/8"]) {
      expect(() => loadConfig({ TRUSTED_PROXIES: value }), value).toThrow("TRUSTED_PROXIES");
    }
  });
});

describe("client address", () => {
  const trusting = (header?: string) =>
    loadConfig({ TRUSTED_PROXIES: "127.0.0.0/8,::1/128,10.0.0.0/8", ...(header ? { CLIENT_IP_HEADER: header } : {}) });

  const cases: { name: string; header?: string; remote: string; headers?: Record<string, string | string[]>; want: string }[] = [
    { name: "direct connection", remote: "203.0.113.7", want: "203.0.113.7" },
    {
      // The attack this guards against: claiming a victim's address to join
      // the room of their network.
      name: "forged header from an untrusted peer is ignored",
      remote: "203.0.113.7",
      headers: { "x-forwarded-for": "198.51.100.9" },
      want: "203.0.113.7",
    },
    { name: "trusted proxy forwards the client", remote: "127.0.0.1", headers: { "x-forwarded-for": "198.51.100.9" }, want: "198.51.100.9" },
    {
      name: "entries the client wrote in front are ignored",
      remote: "127.0.0.1",
      headers: { "x-forwarded-for": "192.0.2.1, 198.51.100.9" },
      want: "198.51.100.9",
    },
    {
      name: "the last address is used even when it is trusted",
      remote: "10.0.0.2",
      headers: { "x-forwarded-for": "192.0.2.1, 198.51.100.9, 10.0.0.3" },
      want: "10.0.0.3",
    },
    {
      name: "invalid last address falls back to the peer",
      remote: "127.0.0.1",
      headers: { "x-forwarded-for": "198.51.100.9, unknown" },
      want: "127.0.0.1",
    },
    { name: "entries with a port", remote: "127.0.0.1", headers: { "x-forwarded-for": "[2001:db8::1]:5000" }, want: "2001:db8::1" },
    {
      name: "IPv4-mapped peer counts as its IPv4 address",
      remote: "::ffff:127.0.0.1",
      headers: { "x-forwarded-for": "198.51.100.9" },
      want: "198.51.100.9",
    },
    { name: "trusted peer without a header", remote: "127.0.0.1", want: "127.0.0.1" },
    {
      name: "single-address header from a trusted proxy",
      header: "Fly-Client-IP",
      remote: "10.0.0.2",
      headers: { "fly-client-ip": "198.51.100.9", "x-forwarded-for": "192.0.2.1, 203.0.113.50" },
      want: "198.51.100.9",
    },
    {
      name: "single-address header from an untrusted peer is ignored",
      header: "Fly-Client-IP",
      remote: "203.0.113.7",
      headers: { "fly-client-ip": "198.51.100.9" },
      want: "203.0.113.7",
    },
    {
      name: "single-address header missing falls back to the peer",
      header: "Fly-Client-IP",
      remote: "10.0.0.2",
      headers: { "x-forwarded-for": "198.51.100.9" },
      want: "10.0.0.2",
    },
    {
      name: "single-address header sent twice falls back to the peer",
      header: "Fly-Client-IP",
      remote: "10.0.0.2",
      headers: { "fly-client-ip": "198.51.100.9, 203.0.113.50" },
      want: "10.0.0.2",
    },
  ];
  for (const { name, header, remote, headers = {}, want } of cases) {
    test(name, () => expect(clientAddress(remote, headers, trusting(header))).toBe(want));
  }

  test("without trusted proxies the headers are never read", () => {
    expect(clientAddress("127.0.0.1", { "x-forwarded-for": "198.51.100.9" }, loadConfig({}))).toBe("127.0.0.1");
  });

  test("an unknown peer has no address", () => {
    expect(clientAddress(undefined, { "x-forwarded-for": "198.51.100.9" }, trusting())).toBeUndefined();
  });
});

test("only the page's own origin and the allowed ones may connect", () => {
  const allowed = ["https://send.example.com"];
  const cases: [string, string | undefined, boolean][] = [
    ["same origin", "http://localhost:3000", true],
    ["same origin, other case", "http://LOCALHOST:3000", true],
    ["no origin (not a browser)", undefined, true],
    ["another site", "https://evil.example", false],
    ["explicitly allowed public origin", "https://send.example.com", true],
    ["allowed host over the wrong scheme", "http://send.example.com", false],
    ["not an origin", "null", false],
  ];
  for (const [name, origin, want] of cases) expect(originAllowed(origin, "localhost:3000", allowed), name).toBe(want);
  expect(originAllowed("https://send.example.com", "localhost:3000", ["send.example.com"]), "allowed by host").toBe(true);
});
