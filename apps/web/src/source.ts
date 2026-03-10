// What the sender picked: a flat list of files with the relative path each
// one keeps on the other side, plus folders that hold no files at all.

export type Selection = {
  /** Shown to the receiver: the folder or file name, or "5 files". */
  name: string;
  files: { path: string; file: File }[];
  /** Empty folders, which no file path would otherwise mention. */
  dirs: string[];
  size: number;
  /** One loose file: the receiver can save it as is instead of a zip. */
  single: boolean;
};

/** A folder can be picked where the browser lets a file input choose one. */
export const canPickFolder = "webkitdirectory" in HTMLInputElement.prototype;

/** From a file input. A folder input sets each file's webkitRelativePath. */
export function fromInput(list: FileList): Selection {
  return describe(
    [...list].map((file) => ({ path: file.webkitRelativePath || file.name, file })),
    [],
  );
}

/**
 * From a drop, which may mix files and folders. The entries must be taken
 * from the event before anything is awaited: the browser empties the
 * DataTransfer as soon as the handler returns.
 */
export async function fromDrop(data: DataTransfer, found: (files: number) => void, signal: AbortSignal): Promise<Selection> {
  const entries = [...data.items].map((item) => item.webkitGetAsEntry?.() ?? null);
  const loose = [...data.files];

  const files: Selection["files"] = [];
  const dirs: string[] = [];

  async function walk(entry: FileSystemEntry): Promise<void> {
    signal.throwIfAborted();
    const path = entry.fullPath.replace(/^\//, "");
    if (entry.isFile) {
      const file = await readable(path, new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)));
      files.push({ path, file });
      found(files.length);
      return;
    }

    const reader = (entry as FileSystemDirectoryEntry).createReader();
    let empty = true;
    for (;;) {
      // One call returns a batch, not the whole folder; an empty batch ends it.
      const batch = await readable(path, new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject)));
      if (batch.length === 0) break;
      empty = false;
      for (const child of batch) await walk(child);
    }
    if (empty) dirs.push(path);
  }

  if (entries.some((e) => e !== null)) {
    for (const entry of entries) {
      if (entry) await walk(entry);
    }
  } else {
    // No entry support: plain files only, folders cannot be read.
    for (const file of loose) files.push({ path: file.name, file });
  }
  return describe(files, dirs);
}

/** The browser's own message for a failed read makes no sense to a person. */
async function readable<T>(path: string, reading: Promise<T>): Promise<T> {
  try {
    return await reading;
  } catch {
    throw new Error(`Could not read "${path}". It may have been moved, or this browser may not be allowed to open it.`);
  }
}

export async function fromDirectory(root: FileSystemDirectoryHandle, found: (files: number) => void, signal: AbortSignal): Promise<Selection> {
  const files: Selection["files"] = [];
  const dirs: string[] = [];

  async function visit(directory: FileSystemDirectoryHandle, path: string): Promise<void> {
    let empty = true;
    for await (const child of directory.values()) {
      signal.throwIfAborted();
      empty = false;
      const relative = `${path}/${child.name}`;
      if (child.kind === "file") {
        files.push({ path: relative, file: await (child as FileSystemFileHandle).getFile() });
        found(files.length);
      } else {
        await visit(child as FileSystemDirectoryHandle, relative);
      }
    }
    if (empty) dirs.push(path);
  }

  await visit(root, root.name);
  return describe(files, dirs);
}

function describe(files: Selection["files"], dirs: string[]): Selection {
  const tops = new Set([...files.map((f) => f.path), ...dirs].map((p) => p.split("/")[0]!));
  const single = files.length === 1 && dirs.length === 0 && !files[0]!.path.includes("/");
  const count = files.length;
  return {
    name: tops.size === 1 ? [...tops][0]! : `${count} ${count === 1 ? "file" : "files"}`,
    files,
    dirs,
    size: files.reduce((sum, f) => sum + f.file.size, 0),
    single,
  };
}
