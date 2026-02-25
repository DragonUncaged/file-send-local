import { defineConfig } from "vite";

// The production build is a static bundle that gets embedded into the Go
// binary, so the app and the API share one origin. During `vite dev`, API
// calls and the WebSocket are proxied to the Go server instead.
export default defineConfig({
  build: { target: "es2022" },
  server: {
    proxy: {
      "/api": { target: "http://localhost:8080", ws: true },
    },
  },
});
