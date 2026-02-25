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

function safeName(name: string): string {
  // Windows drops trailing dots and spaces, which would make two different
  // names collide; ".." must never survive as a segment.
  const cleaned = name.replace(UNSAFE, "_").replace(/[. ]+$/, "");
  return cleaned === "" ? "_" : cleaned;
}

/** "photo.jpg" becomes "photo (2).jpg"; a name without extension gets a suffix. */
export function numbered(name: string, n: number): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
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
