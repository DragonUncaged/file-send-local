// How transfers are going, in words and in total.

import { formatSize } from "./paths";
import { Speed, timeLeft } from "./speed";
import type { Status } from "./transfer";

type Measured = { files: number; filesDone: number; size: number; bytes: number };

/** From 0 to 1. Where there are only empty files, their number has to do. */
export function fraction({ files, filesDone, size, bytes }: Measured): number {
  if (size > 0) return Math.min(bytes / size, 1);
  return files > 0 ? Math.min(filesDone / files, 1) : 0;
}

/** On a narrow screen a line breaks between the parts, never inside "48 MB/s". */
function join(parts: string[]): string {
  return parts.map((part) => part.replaceAll(" ", "\u00a0")).join(" · ");
}

/** For example "42% · 1.2 GB of 2.9 GB · 120 of 3,400 files", then what pace adds to it. */
export function formatProgress(transfer: Measured, pace: string[] = []): string {
  const parts = [`${Math.floor(fraction(transfer) * 100)}%`, `${formatSize(transfer.bytes)} of ${formatSize(transfer.size)}`];
  if (transfer.files > 1) parts.push(`${transfer.filesDone.toLocaleString("en")} of ${transfer.files.toLocaleString("en")} files`);
  return join([...parts, ...pace]);
}

/** For example "Sent in 2 min 5 s · 48 MB/s on average". */
export function formatFinished(done: "Sent" | "Saved", size: number, milliseconds: number): string {
  const parts = [`${done} in ${formatDuration(milliseconds)}`];
  if (size > 0 && milliseconds > 0) parts.push(`${formatSize((size * 1000) / milliseconds)}/s on average`);
  return join(parts);
}

export function formatDuration(milliseconds: number): string {
  if (milliseconds < 1000) return "under a second";
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** A place in a line, after the given number of others. */
export function formatPlace(ahead: number): string {
  if (ahead === 0) return "next in line";
  const place = ahead + 1;
  const ending = place % 100 > 10 && place % 100 < 14 ? "th" : (["th", "st", "nd", "rd"][place % 10] ?? "th");
  return `${place}${ending} in line`;
}

type Counted = { peer: { id: string }; status: Status; finished: boolean; size: number; bytes: number };

/**
 * All transfers in one direction since there was last nothing to do. What
 * goes to different devices runs side by side, so each has its own speed.
 */
export class Total {
  private items = new Set<Counted>();
  private speeds = new Map<string, Speed>();

  add(item: Counted): void {
    this.items.add(item);
  }

  /** To be called on a clock, so a stall shows as one. */
  measure(now: number): void {
    for (const [id, items] of perDevice(this.items)) {
      if (!items.some((i) => i.status === "transferring")) {
        this.speeds.delete(id); // waiting for an answer is not a stall
        continue;
      }
      let speed = this.speeds.get(id);
      if (!speed) this.speeds.set(id, (speed = new Speed()));
      speed.add(now, sum(items, (i) => i.bytes));
    }
  }

  /** For example "3 items left to send · 1.2 GB of 4.0 GB · 48 MB/s · 1 min left"; empty for fewer than two. */
  describe(verb: "send" | "receive"): string {
    const left = [...this.items].filter((i) => !i.finished);
    if (left.length === 0) {
      this.items.clear();
      this.speeds.clear();
    }
    if (left.length < 2) return "";
    const counted = [...this.items].filter((i) => !i.finished || i.status === "done");
    const parts = [
      `${left.length} items left to ${verb}`,
      `${formatSize(sum(counted, (i) => i.bytes))} of ${formatSize(sum(counted, (i) => i.size))}`,
    ];

    let rate = 0;
    let longest = 0;
    for (const [id, items] of perDevice(left)) {
      const speed = this.speeds.get(id)?.current ?? 0;
      const missing = sum(items, (i) => i.size - i.bytes);
      rate += speed;
      // Unknown for a device that has not answered yet, and so for the total.
      if (missing > 0) longest = Math.max(longest, missing / speed);
    }
    if (rate > 0) parts.push(`${formatSize(rate)}/s`);
    if (rate > 0 && Number.isFinite(longest)) parts.push(timeLeft(longest, 1));
    return join(parts);
  }
}

function perDevice(items: Iterable<Counted>): Map<string, Counted[]> {
  const devices = new Map<string, Counted[]>();
  for (const item of items) devices.set(item.peer.id, [...(devices.get(item.peer.id) ?? []), item]);
  return devices;
}

function sum<T>(items: T[], value: (item: T) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}
