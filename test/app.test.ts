// The app as it is started for real: `node server.ts` on the production
// build, with Next.js serving the page and the WebSocket endpoint beside it.
// Needs `pnpm build` first; without a build the tests are skipped, except in
// CI, where the build always runs before them.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WebSocket } from "ws";

const built = existsSync(new URL("../.next/BUILD_ID", import.meta.url));
if (!built && process.env.CI) throw new Error("No production build: run `pnpm build` before the tests.");

describe.skipIf(!built)("the built app", () => {
  let server: ChildProcess;
  let origin: string;

  beforeAll(async () => {
    const port = await freePort();
    origin = `http://localhost:${port}`;
    server = spawn(process.execPath, ["server.ts"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, NODE_ENV: "production", PORT: String(port), REDIS_URL: "", KV_URL: "", VERCEL: "" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    await new Promise<void>((resolve, reject) => {
      server.once("exit", (code) => reject(new Error(`the server exited with code ${code}`)));
      server.stdout!.on("data", (chunk: Buffer) => chunk.toString().includes("file-send-local on") && resolve());
    });
  }, 60_000);

  afterAll(() => void server?.kill());

  /** Opens a WebSocket and resolves with its first message, or rejects with the HTTP status it was refused with. */
  function connect(path: string, headers: Record<string, string> = {}): Promise<{ socket: WebSocket; first: { type: string } }> {
    const socket = new WebSocket(origin.replace("http", "ws") + path, { headers });
    return new Promise((resolve, reject) => {
      socket.once("message", (data) => resolve({ socket, first: JSON.parse(data.toString()) }));
      socket.once("unexpected-response", (_, response) => reject(new Error(`HTTP ${response.statusCode}`)));
      socket.once("error", reject);
    });
  }

  test("serves the page with its security headers", async () => {
    const response = await fetch(origin);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-powered-by")).toBeNull();
    expect(await response.text()).toContain("Devices on your network");
  });

  test("serves the service worker from the root, never from a cache", async () => {
    const response = await fetch(`${origin}/sw.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/javascript/);
    expect(response.headers.get("cache-control")).toBe("no-cache");
  });

  test("reports its health and where the rooms are kept", async () => {
    const response = await fetch(`${origin}/api/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", store: "memory" });
  });

  test("answers a plain request to the WebSocket endpoint with 426", async () => {
    expect((await fetch(`${origin}/api/ws`)).status).toBe(426);
  });

  test("lets two devices find each other over WebSockets", async () => {
    const a = await connect("/api/ws?name=A&kind=desktop");
    expect(a.first).toMatchObject({ type: "hello", self: { name: "A" }, peers: [], network: "local" });
    const joined = new Promise((resolve) => a.socket.once("message", (data) => resolve(JSON.parse(data.toString()))));
    const b = await connect("/api/ws?name=B&kind=phone", { Origin: origin });
    expect(b.first).toMatchObject({ type: "hello", peers: [{ name: "A" }] });
    expect(await joined).toMatchObject({ type: "join", peer: { name: "B", kind: "phone" } });
    a.socket.close();
    b.socket.close();
  });

  test("refuses WebSockets from other sites, and on other paths", async () => {
    await expect(connect("/api/ws?name=X", { Origin: "https://evil.example" })).rejects.toThrow("HTTP 403");
    await expect(connect("/api/other")).rejects.toThrow("HTTP 404");
    await expect(connect("/")).rejects.toThrow("HTTP 404");
  });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}
