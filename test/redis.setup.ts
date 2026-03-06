// Gives the test run a real Redis: the one named by TEST_REDIS_URL (CI uses
// a service container), or else a throwaway redis-server started here if the
// binary is installed. Without either, the Redis tests are skipped loudly,
// except in CI, where that would hide a broken setup.

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    /** Empty when no Redis is available. */
    redisUrl: string;
  }
}

export default async function setup(project: TestProject): Promise<(() => void) | void> {
  if (process.env.TEST_REDIS_URL) return project.provide("redisUrl", process.env.TEST_REDIS_URL);

  if (spawnSync("redis-server", ["--version"]).status !== 0) {
    if (process.env.CI) throw new Error("No Redis for the tests: set TEST_REDIS_URL.");
    console.warn("\nNo redis-server binary and no TEST_REDIS_URL: the Redis tests are SKIPPED.\n");
    return project.provide("redisUrl", "");
  }

  const port = await freePort();
  const redis = spawn("redis-server", ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    redis.once("error", reject);
    redis.once("exit", (code) => reject(new Error(`redis-server exited with code ${code}`)));
    redis.stdout.on("data", (chunk: Buffer) => chunk.toString().includes("Ready to accept connections") && resolve());
  });
  project.provide("redisUrl", `redis://127.0.0.1:${port}`);
  return () => void redis.kill();
}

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
