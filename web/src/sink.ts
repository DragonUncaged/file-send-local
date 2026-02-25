// Where a received transfer ends up. Both ways consume the incoming entries
// one chunk at a time and only ask for the next chunk once the last one is
// written, so a transfer of any size needs only a little memory:
//
//   saveToFolder  writes the tree into a folder the receiver picked
//                 (File System Access API, Chromium browsers).
//   download      one browser download: the file itself, or a zip of the
//                 whole tree, built on the fly and streamed to disk through
//                 the service worker. Without a service worker it has to be
//                 assembled in memory first.

import { makeZip } from "client-zip";
import { numbered } from "./paths";
import type { Entry } from "./transfer";

declare global {
  interface Window {
    // Not in TypeScript's DOM types: only Chromium implements it.
    showDirectoryPicker?: (options?: { mode?: "read" | "readwrite"; id?: string }) => Promise<FileSystemDirectoryHandle>;
  }
}

export const canSaveToFolder = typeof window.showDirectoryPicker === "function";

/** Asks where to save. Resolves to null when the picker is dismissed. */
export async function pickFolder(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await window.showDirectoryPicker!({ mode: "readwrite", id: "received" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
}

/**
 * Recreates the incoming tree inside root. Nothing already there is
 * overwritten: a top-level name that is taken gets a number, e.g. "photos (2)".
 */
export async function saveToFolder(root: FileSystemDirectoryHandle, entries: AsyncIterable<Entry>): Promise<void> {
  const folders = new Map<string, FileSystemDirectoryHandle>([["", root]]);
  const folder = async (path: string): Promise<FileSystemDirectoryHandle> => {
    let handle = folders.get(path);
    if (!handle) {
      const cut = path.lastIndexOf("/");
      const parent = await folder(cut < 0 ? "" : path.slice(0, cut));
      handle = await parent.getDirectoryHandle(path.slice(cut + 1), { create: true });
      folders.set(path, handle);
    }
    return handle;
  };

  const freeNames = new Map<string, string>();
  const freeName = async (name: string): Promise<string> => {
    let free = freeNames.get(name);
    if (!free) {
      free = name;
      for (let n = 2; await exists(root, free); n++) free = numbered(name, n);
      freeNames.set(name, free);
    }
    return free;
  };

  for await (const entry of entries) {
    const parts = entry.path.split("/");
    parts[0] = await freeName(parts[0]!);
    if (entry.dir) {
      await storing(entry.path, folder(parts.join("/")));
      continue;
    }
    const name = parts.pop()!;
    const parent = await storing(entry.path, folder(parts.join("/")));
    const file = await storing(entry.path, parent.getFileHandle(name, { create: true }));
    // Content goes to a temporary file that replaces the target on close,
    // so a transfer that stops midway leaves no half-written file behind.
    const writable = await storing(entry.path, file.createWritable());
    try {
      for await (const chunk of entry.data) {
        await storing(entry.path, writable.write(chunk as Uint8Array<ArrayBuffer>));
      }
      await storing(entry.path, writable.close());
    } catch (error) {
      await writable.abort().catch(() => {});
      throw error;
    }
  }
}

async function exists(folder: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await folder.getFileHandle(name);
    return true;
  } catch (error) {
    // TypeMismatchError: the name is taken by a folder.
    return !(error instanceof DOMException && error.name === "NotFoundError");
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
export async function download(name: string, single: boolean, size: number, entries: AsyncIterable<Entry>): Promise<void> {
  const stream = single ? toStream(contentOf(entries)) : makeZip(zipInputs(entries));
  const filename = single ? name : `${name}.zip`;
  const worker = await downloadWorker();
  if (worker) {
    await streamDownload(worker, filename, single ? size : undefined, stream);
  } else {
    saveBlob(filename, await new Response(stream).blob());
  }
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

let registration: Promise<ServiceWorkerRegistration | null> | undefined;

/**
 * The service worker that turns a stream into a download, or null where
 * there is none: pages not served over HTTPS (other than localhost), and
 * private windows of some browsers.
 */
export async function downloadWorker(): Promise<ServiceWorker | null> {
  if (!("serviceWorker" in navigator)) return null;
  registration ??= navigator.serviceWorker
    .register("/sw.js")
    .then(() => navigator.serviceWorker.ready)
    .catch(() => null);
  const patience = new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000));
  return (await Promise.race([registration, patience]))?.active ?? null;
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
): Promise<void> {
  const reader = stream.getReader();
  const id = crypto.randomUUID();
  const { port1: port, port2: workerPort } = new MessageChannel();
  const frame = document.createElement("iframe");
  frame.hidden = true;
  // Some browsers stop an idle worker even while its response is streaming.
  const keepAlive = setInterval(() => void fetch("/_dl/ping").catch(() => {}), 20_000);

  try {
    await new Promise<void>((resolve, reject) => {
      port.onmessage = async ({ data }: MessageEvent<"ready" | "pull" | "cancel">) => {
        if (data === "ready") {
          frame.src = `/_dl/${id}/${encodeURIComponent(filename)}`;
          document.body.append(frame);
        } else if (data === "cancel") {
          reject(new Error("The download was cancelled in the browser."));
        } else {
          try {
            const { done, value } = await reader.read();
            port.postMessage(done ? { done: true } : { chunk: value });
            if (done) resolve();
          } catch (error) {
            port.postMessage({ error: String(error) });
            reject(error);
          }
        }
      };
      worker.postMessage({ id, filename, size, port: workerPort }, [workerPort]);
    });
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    clearInterval(keepAlive);
    setTimeout(() => frame.remove(), 5000); // let the browser finish the file first
  }
}

function saveBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
