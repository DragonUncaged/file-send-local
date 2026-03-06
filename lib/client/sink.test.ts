import { expect, test, vi } from "vitest";
import type { Entry } from "./transfer";

type MemoryDirectory = {
  handle: FileSystemDirectoryHandle;
  directories: Map<string, MemoryDirectory>;
  files: Map<string, number[]>;
};

function directory(): MemoryDirectory {
  const directories = new Map<string, MemoryDirectory>();
  const files = new Map<string, number[]>();
  const handle = {
    async getDirectoryHandle(name: string) {
      let child = directories.get(name);
      if (!child) {
        child = directory();
        directories.set(name, child);
      }
      return child.handle;
    },
    async getFileHandle(name: string, options?: { create?: boolean }) {
      if (directories.has(name)) throw new DOMException("Directory exists", "TypeMismatchError");
      if (!files.has(name) && !options?.create) throw new DOMException("File missing", "NotFoundError");
      if (!files.has(name)) files.set(name, []);
      return {
        async createWritable() {
          const contents: number[] = [];
          return {
            async write(chunk: Uint8Array) { contents.push(...chunk); },
            async close() { files.set(name, contents); },
          };
        },
      };
    },
  } as unknown as FileSystemDirectoryHandle;
  return { handle, directories, files };
}

async function* selection(byte: number): AsyncGenerator<Entry> {
  yield {
    path: "photos/a.jpg",
    dir: false,
    size: 1,
    data: (async function* () { yield new Uint8Array([byte]); })(),
  };
}

test("concurrent saves of the same folder name land side by side under their own names", async () => {
  vi.stubGlobal("window", {});
  try {
    const { saveToFolder } = await import("./sink");
    const root = directory();
    await Promise.all([
      saveToFolder(root.handle, selection(12)),
      saveToFolder(root.handle, selection(34)),
    ]);

    expect([...root.directories.keys()].sort()).toEqual(["photos", "photos (2)"]);
    expect([...root.directories.values()].map((saved) => saved.files.get("a.jpg")))
      .toEqual(expect.arrayContaining([[12], [34]]));
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a folder already in the destination is left alone and the new one gets a number", async () => {
  vi.stubGlobal("window", {});
  try {
    const { saveToFolder } = await import("./sink");
    const root = directory();
    await saveToFolder(root.handle, selection(1));
    await saveToFolder(root.handle, selection(2));
    await saveToFolder(root.handle, selection(3));

    expect(root.directories.get("photos")?.files.get("a.jpg")).toEqual([1]);
    expect(root.directories.get("photos (2)")?.files.get("a.jpg")).toEqual([2]);
    expect(root.directories.get("photos (3)")?.files.get("a.jpg")).toEqual([3]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a page without a secure context downloads a small transfer from memory", async () => {
  vi.resetModules();
  const link = { href: "", download: "", hidden: false, click: vi.fn(), remove: vi.fn() };
  let saved: Blob | undefined;
  vi.stubGlobal("window", { isSecureContext: false });
  vi.stubGlobal("document", { createElement: () => link, body: { append: vi.fn() } });
  const createUrl = vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    saved = blob as Blob;
    return "blob:saved";
  });
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.useFakeTimers();

  try {
    const { download, downloadBlocked } = await import("./sink");
    await expect(downloadBlocked(1)).resolves.toBeNull();
    await download("a.jpg", true, 1, selection(12), new AbortController().signal);

    expect(link.download).toBe("a.jpg");
    expect(link.click).toHaveBeenCalledOnce();
    expect([...new Uint8Array(await saved!.arrayBuffer())]).toEqual([12]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(revokeUrl).toHaveBeenCalledWith("blob:saved");
  } finally {
    createUrl.mockRestore();
    revokeUrl.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test("a page without a secure context refuses a transfer above the memory limit before reading it", async () => {
  vi.resetModules();
  const createElement = vi.fn();
  const entries = { [Symbol.asyncIterator]: vi.fn(() => selection(12)) };
  vi.stubGlobal("window", { isSecureContext: false });
  vi.stubGlobal("document", { createElement });

  try {
    const { download, downloadBlocked, MEMORY_DOWNLOAD_LIMIT } = await import("./sink");
    const tooLarge = MEMORY_DOWNLOAD_LIMIT + 1;

    await expect(downloadBlocked(MEMORY_DOWNLOAD_LIMIT)).resolves.toBeNull();
    await expect(downloadBlocked(tooLarge)).resolves.toMatch(/200 MB.*HTTPS or localhost/);
    await expect(download("big.zip", false, tooLarge, entries, new AbortController().signal)).rejects.toThrow(/HTTPS or localhost/);
    expect(entries[Symbol.asyncIterator]).not.toHaveBeenCalled();
    expect(createElement).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a sender that delivers more than the memory limit is stopped and nothing is saved", async () => {
  vi.resetModules();
  const createElement = vi.fn();
  vi.stubGlobal("window", { isSecureContext: false });
  vi.stubGlobal("document", { createElement });

  try {
    const { download, MEMORY_DOWNLOAD_LIMIT } = await import("./sink");
    const chunk = new Uint8Array(32 * 1024 * 1024);
    let sent = 0;
    async function* flood(): AsyncGenerator<Entry> {
      yield {
        path: "a.bin",
        dir: false,
        size: 1,
        data: (async function* () {
          for (;;) {
            sent += chunk.byteLength;
            yield chunk;
          }
        })(),
      };
    }

    await expect(download("a.bin", true, 1, flood(), new AbortController().signal)).rejects.toThrow(/HTTPS or localhost/);
    expect(sent).toBeLessThanOrEqual(MEMORY_DOWNLOAD_LIMIT + chunk.byteLength);
    expect(createElement).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

test.each(["lost startup", "lost worker after first chunk", "lost completion", "transfer cancellation", "acknowledged completion"] as const)("cleans up a streamed download after %s", async (failure) => {
  vi.useFakeTimers();
  vi.resetModules();
  const frame = { src: "", hidden: false, remove: vi.fn() };
  let appendFrame!: () => void;
  const appended = new Promise<void>((resolve) => { appendFrame = resolve; });
  let workerPort: MessagePort | undefined;

  const worker = {
    scriptURL: "https://send.test/sw.js?protocol=2",
    postMessage({ port }: { port: MessagePort }) {
      workerPort = port;
      port.postMessage("ready-v2");
    },
  };
  vi.stubGlobal("window", { isSecureContext: true });
  vi.stubGlobal("document", { createElement: () => frame, body: { append: appendFrame } });
  const ready = Promise.resolve({ active: worker });
  vi.stubGlobal("navigator", { serviceWorker: { register: () => ready, ready } });
  const ping = vi.fn(async () => new Response("ok"));
  vi.stubGlobal("fetch", ping);

  try {
    const { download } = await import("./sink");
    const controller = new AbortController();
    const saving = download("a.jpg", true, 1, selection(12), controller.signal);
    const message = {
      "lost startup": "did not start",
      "lost worker after first chunk": "stopped responding",
      "lost completion": "stopped responding",
      "transfer cancellation": "Transfer stopped",
      "acknowledged completion": undefined,
    }[failure];
    const rejected = message === undefined ? undefined : expect(saving).rejects.toThrow(message);
    await appended;

    if (failure === "lost startup") {
      await vi.advanceTimersByTimeAsync(20_000);
    } else {
      await new Promise<void>((resolve) => {
        workerPort!.onmessage = () => resolve();
        workerPort!.postMessage("pull");
      });
      if (failure === "lost completion" || failure === "acknowledged completion") {
        const final = await new Promise<unknown>((resolve) => {
          workerPort!.onmessage = ({ data }) => resolve(data);
          workerPort!.postMessage("pull");
        });
        expect(final).toEqual({ done: true });
      }
      if (failure === "lost worker after first chunk" || failure === "lost completion") {
        await vi.advanceTimersByTimeAsync(40_000);
        expect(ping).toHaveBeenCalledWith("/_dl/ping");
      } else if (failure === "acknowledged completion") {
        expect(vi.getTimerCount()).toBe(1);
        workerPort!.postMessage("complete");
        await saving;
        await vi.advanceTimersByTimeAsync(5000);
      } else {
        controller.abort(new Error("Transfer stopped"));
      }
    }

    await rejected;
    expect(frame.remove).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    workerPort?.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test("stops before reading a download when an older worker is still active", async () => {
  vi.resetModules();
  const worker = {
    scriptURL: "https://send.test/sw.js",
    postMessage: vi.fn(),
  };
  const registration = { active: worker };
  const ready = Promise.resolve(registration);
  const register = vi.fn(() => ready);
  const createElement = vi.fn();
  const entries = { [Symbol.asyncIterator]: vi.fn(() => selection(12)) };
  vi.stubGlobal("window", { isSecureContext: true });
  vi.stubGlobal("document", { createElement });
  vi.stubGlobal("navigator", { serviceWorker: { register, ready } });

  try {
    const { download, downloadWorker } = await import("./sink");

    await expect(downloadWorker()).resolves.toBeNull();
    await expect(download("a.jpg", true, 1, entries, new AbortController().signal)).rejects.toThrow(/reload/i);
    expect(register).toHaveBeenCalledWith("/sw.js?protocol=2");
    expect(entries[Symbol.asyncIterator]).not.toHaveBeenCalled();
    expect(createElement).not.toHaveBeenCalled();
    expect(worker.postMessage).not.toHaveBeenCalled();

    registration.active = { scriptURL: "https://send.test/sw.js?protocol=2", postMessage: vi.fn() };
    await expect(downloadWorker()).resolves.toBe(registration.active);
  } finally {
    vi.unstubAllGlobals();
  }
});
