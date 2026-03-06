// The device-discovery WebSocket, as Vercel serves it. Next.js has no API
// for a WebSocket upgrade; on Vercel, upgradeWebSocket() from
// @vercel/functions performs it inside this route handler. Anywhere else the
// upgrade never reaches this file: server.ts accepts it and runs the same
// code from lib/server.

import { getDeadline, ipAddress, upgradeWebSocket } from "@vercel/functions";
import { accept, refusal, sharedApp } from "@/lib/server/accept.ts";
import { MAX_MESSAGE_BYTES } from "@/lib/server/rules.ts";

/**
 * The longest Vercel lets a function, and with it a WebSocket, run on the
 * Hobby plan. Before it is reached the page opens its next connection.
 */
export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  const { headers } = request;
  const app = sharedApp();
  // Off Vercel only plain requests get here, and are told what this is. On
  // Vercel the platform decides what an upgrade is, and I do not know that
  // it hands the hop-by-hop Upgrade header on, so its absence refuses nothing.
  const upgrade = headers.get("upgrade") ?? (process.env.VERCEL ? "websocket" : null);
  const refused = refusal(app, { upgrade, origin: headers.get("origin"), host: headers.get("host") });
  if (refused) return refused;

  // End the connection a little before Vercel would, so that it ends with a
  // close frame and the page reconnects at once.
  const deadline = getDeadline()?.getTime() ?? Date.now() + maxDuration * 1000;
  const lifetime = deadline - Date.now() - 10_000;

  try {
    return await upgradeWebSocket(
      // Vercel sets x-real-ip, which ipAddress() reads, to the visitor's
      // public address and overwrites whatever the client sent.
      (socket) => accept(app, socket, new URL(request.url), ipAddress(request), lifetime),
      { maxPayload: MAX_MESSAGE_BYTES },
    );
  } catch (error) {
    // Not an upgrade after all, or one that broke off. Logged, because on
    // Vercel this is the only trace a failing upgrade leaves.
    console.error("WebSocket upgrade failed:", error instanceof Error ? error.message : error);
    return refusal(app, {})!;
  }
}
