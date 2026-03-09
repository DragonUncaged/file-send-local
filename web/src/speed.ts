/** How far back the speed looks, so it settles but still follows changes. */
const SPAN = 5000;
/** Less than this says more about bursts than about speed. */
const MIN_SPAN = 1000;

/** Transfer speed over the last few seconds. */
export class Speed {
  private samples: { at: number; bytes: number }[] = [];

  add(at: number, bytes: number): void {
    this.samples.push({ at, bytes });
    while (this.samples.length > 2 && at - this.samples[1]!.at >= SPAN) this.samples.shift();
  }

  /** Bytes a second, or undefined until there is enough to go by. */
  get current(): number | undefined {
    const first = this.samples[0];
    const last = this.samples.at(-1);
    if (!first || !last || last.at - first.at < MIN_SPAN) return undefined;
    return ((last.bytes - first.bytes) * 1000) / (last.at - first.at);
  }
}

/** Rough time left, e.g. "2 min left". */
export function timeLeft(bytes: number, speed: number): string {
  const seconds = Math.ceil(bytes / speed);
  if (seconds < 60) return `${seconds} s left`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min left`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}
