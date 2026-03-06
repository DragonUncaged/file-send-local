import type { NextConfig } from "next";

const config: NextConfig = {
  // These run as plain Node packages. Bundling them would give the route
  // handler its own copy of ws, apart from the one @vercel/functions loads.
  serverExternalPackages: ["@vercel/functions", "ws", "ioredis"],
  poweredByHeader: false,
  async headers() {
    return [
      {
        // Keeps other sites from framing the UI (a framed page could be used
        // to trick someone into accepting a transfer) and browsers from
        // guessing content types.
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
      {
        // The service worker must be current after a deploy.
        source: "/sw.js",
        headers: [{ key: "Cache-Control", value: "no-cache" }],
      },
    ];
  },
};

export default config;
