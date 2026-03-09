// Decides where a dropped or picked selection goes, and keeps it until it can
// go there: reading a folder takes time, and devices come and go meanwhile.

import type { Peer } from "./signaling";
import type { Selection } from "./source";

/** A drag from outside the page that brings files, not selected text or a link. */
export function carriesFiles(data: DataTransfer | null): boolean {
  return data?.types.includes("Files") ?? false;
}

/**
 * The device a drop goes to, or null when the person has to choose one.
 * card is the id of the device card under the drop, if any.
 */
export function destination(peers: Peer[], card: string | undefined): Peer | null {
  if (card !== undefined) return peers.find((p) => p.id === card) ?? null;
  return peers.length === 1 ? peers[0]! : null;
}

/** Reads a selection, reporting how many files it has found so far. */
export type Read = (found: (files: number) => void, signal: AbortSignal) => Promise<Selection>;

type Reading = {
  /** Null when the person chooses the device once it is read. */
  to: Peer | null;
  files: number;
  /** Taking long enough to be worth showing. */
  slow: boolean;
  abort: AbortController;
};

const SLOW_AFTER = 200;

export class Outbox {
  /** Waits for the person to choose a device. Never sent on its own. */
  held: Selection | null = null;
  private readings: Reading[] = [];
  private peers: Peer[] = [];

  constructor(
    private deliver: (peer: Peer, selection: Selection) => void,
    private onChange: () => void,
    /** Shows a problem in words; an empty text clears the last one. */
    private tell: (message: string) => void,
  ) {}

  /** The newest selection that is taking a while to read. */
  get reading(): Reading | undefined {
    return this.readings.findLast((r) => r.slow);
  }

  /** The devices are there to be chosen from, though maybe not ready yet. */
  get choosing(): boolean {
    return this.held !== null || this.reading?.to === null;
  }

  setPeers(peers: Peer[]): void {
    this.peers = peers;
  }

  /** read is called at once, because a drop's contents are gone a moment later. */
  async add(to: Peer | null, read: Read): Promise<void> {
    const reading: Reading = { to, files: 0, slow: false, abort: new AbortController() };
    const { signal } = reading.abort;
    this.readings.push(reading);
    this.tell("");
    const timer = setTimeout(() => {
      reading.slow = true;
      this.onChange();
    }, SLOW_AFTER);

    try {
      const selection = await read((files) => {
        reading.files = files;
        if (reading.slow) this.onChange();
      }, signal);
      if (signal.aborted) return;
      if (selection.files.length === 0 && selection.dirs.length === 0) {
        this.tell("Nothing to send: there were no files or folders in that.");
      } else if (to && this.present(to)) {
        this.deliver(to, selection);
      } else {
        // An older drop that is still being read must not replace this one.
        for (const older of this.readings.slice(0, this.readings.indexOf(reading))) {
          if (!older.to) older.abort.abort();
        }
        this.held = selection;
        if (to) this.tell(`${to.name} is no longer connected. Your selection is kept, so you can choose another device.`);
      }
    } catch (error) {
      if (!signal.aborted) this.tell(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
      this.readings = this.readings.filter((r) => r !== reading);
      this.onChange();
    }
  }

  /** The person chose a device for what is held. */
  sendHeld(peer: Peer): void {
    if (!this.held || !this.present(peer)) return;
    const selection = this.held;
    this.held = null;
    this.tell("");
    this.deliver(peer, selection);
    this.onChange();
  }

  /** Stops the reading that is shown, or else lets go of what is held. */
  clear(): void {
    const { reading } = this;
    if (reading) {
      reading.abort.abort();
      this.readings = this.readings.filter((r) => r !== reading);
    } else {
      this.held = null;
    }
    this.tell("");
    this.onChange();
  }

  private present(peer: Peer): boolean {
    return this.peers.some((p) => p.id === peer.id);
  }
}
