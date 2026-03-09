// A path that arrives from another device is untrusted input: it decides
// where a file is created on this one. Everything here keeps it relative
// and inside the folder the receiver chose.

// Characters no common filesystem accepts in a name, plus the separators.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f<>:"|?*\\/]/g;

/**
 * Turns a sender's path into one that is safe to create: forward slashes,
 * no empty, "." or ".." segments, and no characters a filesystem refuses.
 */
export function safePath(path: string): string {
  const segments = path
    .split(/[\\/]+/)
    .filter((s) => s !== "" && s !== ".")
    .map(safeName);
  return segments.length > 0 ? segments.join("/") : "unnamed";
}

const MAX_COMPONENT_BYTES = 255;
const encoder = new TextEncoder();

export function wellFormed(value: string): string {
  return value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
}

function safeName(name: string): string {
  // Windows drops trailing dots and spaces, which would make two different
  // names collide; ".." must never survive as a segment.
  const cleaned = wellFormed(name).replace(UNSAFE, "_").replace(/[. ]+$/, "");
  return fitName(cleaned || "_", "");
}

type Directory = {
  children: Map<string, { name: string; directory?: Directory; declared: boolean }>;
  names: Set<string>;
  nextSuffix: Map<string, number>;
};

function directory(): Directory {
  return { children: new Map(), names: new Set(), nextSuffix: new Map() };
}

function nameKey(name: string): string {
  return name.normalize().toUpperCase().normalize();
}

export class ReceivePaths {
  private root = directory();

  allocate(path: string, isDirectory: boolean): string {
    const segments = path.split("/");
    if (segments.some((segment) => !segment)) throw new Error("An entry arrived with an invalid path.");

    const destination: string[] = [];
    let current = this.root;
    for (const [index, segment] of segments.entries()) {
      const last = index === segments.length - 1;
      const needsDirectory = !last || isDirectory;
      let child = current.children.get(segment);
      if (child) {
        if (Boolean(child.directory) !== needsDirectory || (last && child.declared)) {
          throw new Error("An entry arrived with a duplicate or conflicting path.");
        }
      } else {
        const base = safeName(segment);
        let name = base;
        const key = nameKey(base);
        if (current.names.has(key)) {
          let suffix = current.nextSuffix.get(base) ?? 2;
          do {
            name = numbered(base, suffix++);
          } while (current.names.has(nameKey(name)));
          current.nextSuffix.set(base, suffix);
        }
        current.names.add(nameKey(name));
        child = { name, directory: needsDirectory ? directory() : undefined, declared: false };
        current.children.set(segment, child);
      }
      destination.push(child.name);
      if (last) child.declared = true;
      else current = child.directory!;
    }
    return destination.join("/");
  }
}

/** "photo.jpg" becomes "photo (2).jpg"; a name without extension gets a suffix. */
export function numbered(name: string, n: number): string {
  return fitName(name, ` (${n})`);
}

function fitName(name: string, suffix: string): string {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const available = MAX_COMPONENT_BYTES - suffix.length;
  if (encoder.encode(name).length <= available) return stem + suffix + ext;

  const extension = truncate(ext, available - 1);
  const base = truncate(stem, available - encoder.encode(extension).length);
  return (base || "_") + suffix + extension;
}

function truncate(value: string, bytes: number): string {
  const { read } = encoder.encodeInto(value, new Uint8Array(bytes));
  return value.slice(0, read).replace(/[. ]+$/, "");
}

/** Human-readable byte count, e.g. "1.4 GB". */
export function formatSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** What a selection holds, e.g. "3 files · 1.4 GB". */
export function formatContents(files: number, size: number): string {
  if (files === 0) return "Empty folders only";
  return `${files.toLocaleString("en")} ${files === 1 ? "file" : "files"} · ${formatSize(size)}`;
}
