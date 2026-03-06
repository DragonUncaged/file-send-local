// Where a received transfer ends up. Both ways consume the incoming entries
// one chunk at a time and only ask for the next chunk once the last one is
// written, so a transfer of any size needs only a little memory:
//
//   saveToFolder  writes the tree into a folder the receiver picked
//                 (File System Access API, Chromium browsers).
//   download      one browser download: the file itself, or a zip of the
//                 whole tree, built on the fly and streamed to disk through
//                 the service worker.
//
// A page opened over plain HTTP has neither, so there a small transfer is
// held in memory instead; see MEMORY_DOWNLOAD_LIMIT.

import { makeZip } from "client-zip";
import { formatSize, numbered, wellFormed } from "./paths";
import type { Entry } from "./transfer";

declare global {
  interface Window {
    // Not in TypeScript's DOM types: only Chromium implements it.
    showDirectoryPicker?: (options?: { mode?: "read" | "readwrite"; id?: string }) => Promise<FileSystemDirectoryHandle>;
  }
}

// Only a browser can answer this; the server renders the page too.
export const canSaveToFolder = typeof window !== "undefined" && typeof window.showDirectoryPicker === "function";

/** Asks where to save. Resolves to null when the picker is dismissed. */
export async function pickFolder(mode: "read" | "readwrite" = "readwrite"): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await window.showDirectoryPicker!({ mode, id: mode === "read" ? "send" : "received" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
}

/**
 * Recreates the incoming tree inside root under its own name. Nothing already
 * there is overwritten: a top-level name that is taken gets a number, e.g.
 * "photos (2)".
 */
export async function saveToFolder(root: FileSystemDirectoryHandle, entries: AsyncIterable<Entry>): Promise<void> {
  const folders = new Map<string, FileSystemDirectoryHandle>([["", root]]);
  const folder = async (path: string): Promise<FileSystemDirectoryHandle> => {
    let handle = folders.get(path);
    if (!handle) {
      const cut = path.lastIndexOf("/");
      const parent = await folder(cut < 0 ? "" : path.slice(0, cut));
      handle = await create(parent, path.slice(cut + 1), cut < 0, (name) => parent.getDirectoryHandle(name, { create: true }));
      folders.set(path, handle);
    }
    return handle;
  };

  for await (const entry of entries) {
    if (entry.dir) {
      await storing(entry.path, folder(entry.path));
      continue;
    }
    const cut = entry.path.lastIndexOf("/");
    const parent = await storing(entry.path, folder(cut < 0 ? "" : entry.path.slice(0, cut)));
    const { file, name } = await storing(
      entry.path,
      create(parent, entry.path.slice(cut + 1), cut < 0, async (name) => ({
        file: await parent.getFileHandle(name, { create: true }),
        name,
      })),
    );
    let writable: FileSystemWritableFileStream | undefined;
    try {
      writable = await storing(entry.path, file.createWritable());
      for await (const chunk of entry.data) {
        await storing(entry.path, writable.write(chunk as Uint8Array<ArrayBuffer>));
      }
      await storing(entry.path, writable.close());
    } catch (error) {
      await writable?.abort().catch(() => {});
      await parent.removeEntry(name).catch(() => {});
      throw error;
    }
  }
}

/**
 * Creates a file or directory under a name nothing else has. At the top of
 * the chosen folder a taken name gets a number. Deeper down everything
 * belongs to this transfer, so a taken name means something else wrote there
 * and the save stops.
 */
function create<T>(
  parent: FileSystemDirectoryHandle,
  name: string,
  topLevel: boolean,
  make: (name: string) => Promise<T>,
): Promise<T> {
  return oneAtATime(async () => {
    let free = name;
    for (let n = 2; await exists(parent, free); n++) {
      if (!topLevel) throw new Error("The destination name is already in use.");
      free = numbered(name, n);
    }
    return make(free);
  });
}

// The browser has no "create only if absent", so finding a free name and
// creating it are two steps. A lock keeps two saves on this site, in this tab
// or another, from choosing the same name between those steps. The lock is
// per origin. Two different addresses of the app saving the same name into
// the same local folder at the same moment can still collide. That is
// deliberate: closing it meant a wrapper folder with a random name around
// every transfer, which is worse for everyone to avoid a case that needs two
// sites and exact timing.
let queue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request("file-send-local:save-name", work) as Promise<T>;
  const result = queue.then(work);
  queue = result.catch(() => {});
  return result;
}

async function exists(folder: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await folder.getFileHandle(name);
    return true;
  } catch (error) {
    if (error instanceof DOMException) {
      if (error.name === "NotFoundError") return false;
      if (error.name === "TypeMismatchError") return true; // a directory has the name
    }
    throw error; // e.g. access to the folder was revoked
  }
}

/** Names the file in errors from the filesystem, which do not. */
async function storing<T>(path: string, operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not save "${path}": ${reason}`, { cause: error });
  }
}

/**
 * Saves the transfer as one browser download: the file itself when it is a
 * single file, otherwise "<name>.zip" holding the whole tree.
 */
export async function download(
  name: string,
  single: boolean,
  size: number,
  entries: AsyncIterable<Entry>,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  let worker: ServiceWorker | null = null;
  if (window.isSecureContext) {
    worker = await downloadWorker();
    signal.throwIfAborted();
    if (!worker) throw new Error(DOWNLOAD_UNAVAILABLE);
  } else if (size > MEMORY_DOWNLOAD_LIMIT) {
    throw new Error(TOO_LARGE_FOR_MEMORY);
  }

  const stream = single ? toStream(contentOf(entries)) : makeZip(zipInputs(entries));
  const filename = wellFormed(single ? name : `${name}.zip`);
  if (worker) await streamDownload(worker, filename, single ? size : undefined, stream, signal);
  else await memoryDownload(filename, stream, signal);
}

/**
 * Streaming to disk needs a service worker and saving into a folder needs
 * the directory picker. Browsers offer both only on HTTPS and localhost. A
 * page opened as http://<LAN address> has neither, and that is how the app
 * is used when it runs on a laptop at home. There, and only there, a
 * transfer up to this size is held in memory and handed to the browser as
 * one download. This fallback is deliberate. The cap keeps memory bounded,
 * and a larger transfer is refused with a pointer to HTTPS. Wherever
 * streaming exists, nothing is ever held in memory.
 */
export const MEMORY_DOWNLOAD_LIMIT = 200 * 1024 * 1024;

const TOO_LARGE_FOR_MEMORY =
  `This page is open over plain HTTP, where the browser has to hold a download in memory, so it can receive at most ${formatSize(MEMORY_DOWNLOAD_LIMIT)} at a time. ` +
  "Open the app over HTTPS or localhost to receive larger transfers.";

/** Why a transfer of this size cannot be downloaded on this page, or null when it can. */
export async function downloadBlocked(size: number): Promise<string | null> {
  if (!window.isSecureContext) return size > MEMORY_DOWNLOAD_LIMIT ? TOO_LARGE_FOR_MEMORY : null;
  return (await downloadWorker()) ? null : DOWNLOAD_UNAVAILABLE;
}

async function memoryDownload(filename: string, stream: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<void> {
  const reader = stream.getReader();
  const parts: Blob[] = [];
  let held = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      held += value.byteLength;
      // The offer's size was checked before accepting; this holds a sender to it.
      if (held > MEMORY_DOWNLOAD_LIMIT) throw new Error(TOO_LARGE_FOR_MEMORY);
      parts.push(new Blob([value as Uint8Array<ArrayBuffer>]));
    }
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  const url = URL.createObjectURL(new Blob(parts, { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000); // after the browser has taken the data
}

async function* contentOf(entries: AsyncIterable<Entry>): AsyncGenerator<Uint8Array> {
  for await (const entry of entries) yield* entry.data;
}

// Files are stored uncompressed: photos, video and archives do not shrink,
// and the transfer is local anyway.
async function* zipInputs(entries: AsyncIterable<Entry>) {
  for await (const entry of entries) {
    yield entry.dir ? { name: `${entry.path}/` } : { name: entry.path, size: entry.size, input: entry.data };
  }
}

function toStream(chunks: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = chunks[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

const DOWNLOAD_WORKER_URL = "/sw.js?protocol=2";
const DOWNLOAD_UNAVAILABLE = "Downloads need an up-to-date service worker. Open this page over HTTPS or localhost and reload.";

let registration: Promise<ServiceWorkerRegistration | null> | undefined;

/**
 * The active service worker for this download protocol, if available.
 */
export async function downloadWorker(): Promise<ServiceWorker | null> {
  if (!("serviceWorker" in navigator)) return null;
  registration ??= navigator.serviceWorker
    .register(DOWNLOAD_WORKER_URL)
    .then(() => navigator.serviceWorker.ready)
    .catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const patience = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 3000); });
  try {
    const worker = (await Promise.race([registration, patience]))?.active;
    if (!worker || worker.scriptURL !== new URL(DOWNLOAD_WORKER_URL, worker.scriptURL).href) return null;
    return worker;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Hands the stream to the service worker and starts a download it answers.
 * The worker asks for one chunk at a time as the browser writes the file,
 * so the pace of the disk reaches all the way back to the sending device.
 */
async function streamDownload(
  worker: ServiceWorker,
  filename: string,
  size: number | undefined,
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<void> {
  const reader = stream.getReader();
  const id = crypto.randomUUID();
  const { port1: port, port2: workerPort } = new MessageChannel();
  const frame = document.createElement("iframe");
  frame.hidden = true;
  let rejectDownload: (reason: unknown) => void = () => {};
  let awaitingPong = false;
  let compatible = false;
  let awaitingCompletion = false;
  const keepAlive = setInterval(() => {
    if (!compatible) return;
    if (awaitingPong) {
      rejectDownload(new Error("The browser download stopped responding."));
      return;
    }
    void fetch("/_dl/ping").catch(() => {});
    awaitingPong = true;
    try {
      port.postMessage("ping");
    } catch (error) {
      rejectDownload(error);
    }
  }, 20_000);

  const abort = () => rejectDownload(signal.reason);
  const startup = setTimeout(() => rejectDownload(new Error("The browser download did not start.")), 10_000);
  let completed = false;
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    await new Promise<void>((resolve, reject) => {
      rejectDownload = reject;
      port.onmessage = async ({ data }: MessageEvent<"ready" | "ready-v2" | "pull" | "cancel" | "pong" | "complete">) => {
        try {
          if (data === "ready") {
            reject(new Error(DOWNLOAD_UNAVAILABLE));
          } else if (data === "ready-v2") {
            compatible = true;
            frame.src = `/_dl/${id}/${encodeURIComponent(filename)}`;
            document.body.append(frame);
          } else if (data === "cancel") {
            reject(new Error("The download was cancelled in the browser."));
          } else if (data === "pong") {
            awaitingPong = false;
          } else if (data === "complete" && awaitingCompletion) {
            resolve();
          } else if (data === "pull") {
            clearTimeout(startup);
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            awaitingCompletion = done;
            port.postMessage(done ? { done: true } : { chunk: value });
          }
        } catch (error) {
          reject(error);
        }
      };
      worker.postMessage({ id, filename, size, protocol: 2, port: workerPort }, [workerPort]);
    });
    completed = true;
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    try {
      port.postMessage({ error: String(error) });
    } catch {
      throw error;
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    clearTimeout(startup);
    clearInterval(keepAlive);
    port.close();
    reader.releaseLock();
    if (completed) setTimeout(() => frame.remove(), 5000); // let the browser finish the file first
    else frame.remove();
  }
}
