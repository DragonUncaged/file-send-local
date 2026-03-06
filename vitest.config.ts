import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The Redis tests start a Redis server once for the whole run.
    globalSetup: ["./test/redis.setup.ts"],
    // The server tests wait on real sockets and timers.
    testTimeout: 15_000,
  },
});
