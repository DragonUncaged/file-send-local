// Service worker with one job: turn a stream the page produces into a real
// browser download, so a received file or zip goes straight to disk instead
// of being held in memory. It caches nothing and touches no other request.
//
// The page posts {id, filename, size, port}, then opens /_dl/<id>/<filename>.
// That request is answered here with a response whose body is pulled from
// the page over the port, one chunk per "pull".

const pending = new Map();

// Take over the page that registered this worker right away: its keep-alive
// requests during a long download only reach the worker once it is in control.
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  const { id, filename, size, port, protocol } = event.data;
  pending.set(id, { filename, size, port, protocol });
  port.onmessage = ({ data }) => {
    if (typeof data.error === "string") {
      pending.delete(id);
      port.close();
    }
  };
  port.postMessage(protocol === 2 ? "ready-v2" : "ready");
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith("/_dl/")) return;

  const id = url.pathname.split("/")[2];
  if (id === "ping") {
    event.respondWith(new Response("ok"));
    return;
  }
  const download = pending.get(id);
  if (!download) {
    event.respondWith(new Response("This download is no longer available.", { status: 404 }));
    return;
  }
  pending.delete(id);

  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeRFC5987(download.filename)}`,
    "X-Content-Type-Options": "nosniff",
  });
  if (download.size !== undefined) headers.set("Content-Length", String(download.size));
  event.respondWith(new Response(pulledFrom(download.port, download.protocol), { headers }));
});

// The browser calls pull when it wants more, which is as fast as it can
// write to disk; nothing is read from the page ahead of that.
function pulledFrom(port, protocol) {
  let finishPull;
  return new ReadableStream({
    start(controller) {
      port.onmessage = ({ data }) => {
        if (data === "ping") {
          port.postMessage("pong");
          return;
        }
        if (data.chunk) {
          controller.enqueue(data.chunk);
        } else {
          if (typeof data.error === "string") controller.error(new Error(data.error));
          else {
            controller.close();
            if (data.done && protocol === 2) port.postMessage("complete");
          }
          port.close();
        }
        finishPull?.();
        finishPull = undefined;
      };
    },
    pull() {
      return new Promise((resolve) => {
        finishPull = resolve;
        port.postMessage("pull");
      });
    },
    cancel() {
      port.postMessage("cancel");
      port.close();
      finishPull?.();
    },
  });
}

function encodeRFC5987(name) {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}
