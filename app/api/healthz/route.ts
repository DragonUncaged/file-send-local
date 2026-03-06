import { roomStore } from "@/lib/server/accept.ts";

/** Says whether the server can do its job, and where it keeps rooms. */
export function GET(): Response {
  const store = roomStore();
  if (store === "missing") {
    return Response.json({ status: "unavailable", error: "Redis is not configured" }, { status: 503 });
  }
  return Response.json({ status: "ok", store });
}
