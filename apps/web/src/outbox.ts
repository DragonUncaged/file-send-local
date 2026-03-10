// Decides where a dropped or picked selection goes, and keeps it until it can
// go there: reading a folder takes time, and devices come and go meanwhile.

import type { Peer } from "./signaling";
import type { Selection } from "./source";
import type { Place } from "./transfer";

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

/** Something the person dropped or picked, from the moment it is being read. */
export type Chosen = {
  /** Files found so far. */
  readonly files: number;
  /** Set once it is read. */
  readonly selection?: Selection;
  /** The devices it goes to as soon as it is read. */
  readonly places: readonly { peer: Peer }[];
};

type Entry = {
  files: number;
  selection?: Selection;
  /** Taking long enough to read to be worth showing. */
  slow: boolean;
  abort: AbortController;
  /** Its places in the lines to the devices it goes to, kept while it is read. */
  places: { peer: Peer; place: Place }[];
};

const SLOW_AFTER = 200;

export class Outbox {
  /** Waits for the person to choose a device. Never sent on its own. */
  private held: Entry[] = [];
  /** The devices what is held was sent to; it can still go to others. */
  private sentTo = new Map<string, Peer>();
  private reading: Entry[] = [];
  private peers: Peer[] = [];

  constructor(
    private reserve: (peer: Peer) => Place,
    private onChange: () => void,
    /** Shows a problem in words; an empty text clears the last one. */
    private tell: (message: string) => void,
  ) {}

  /** What waits for a device to be chosen, in the order it was added. */
  get waiting(): readonly Chosen[] {
    return this.held.filter((e) => e.selection || e.slow);
  }

  /** What takes a while to read and already has a device to go to. */
  get onTheirWay(): readonly Chosen[] {
    return this.reading.filter((e) => e.slow && !this.held.includes(e));
  }

  /** The devices are there to be chosen from. */
  get choosing(): boolean {
    return this.waiting.length > 0;
  }

  /** The devices that already have what is held in their line. */
  get goingTo(): Peer[] {
    return [...this.sentTo.values()];
  }

  setPeers(peers: Peer[]): void {
    this.peers = peers;
    this.closeWhenAllHaveIt();
  }

  /** read is called at once, because a drop's contents are gone a moment later. */
  async add(to: Peer | null, read: Read): Promise<void> {
    const entry: Entry = { files: 0, slow: false, abort: new AbortController(), places: [] };
    const { signal } = entry.abort;
    if (to) entry.places.push({ peer: to, place: this.reserve(to) });
    else this.hold(entry);
    this.reading.push(entry);
    this.tell("");
    const timer = setTimeout(() => {
      entry.slow = true;
      this.onChange();
    }, SLOW_AFTER);

    try {
      const selection = await read((files) => {
        entry.files = files;
        if (entry.slow) this.onChange();
      }, signal);
      if (signal.aborted) return;
      if (selection.files.length === 0 && selection.dirs.length === 0) {
        this.drop(entry);
        this.tell("Nothing to send: there were no files or folders in that.");
      } else {
        entry.selection = selection;
        entry.files = selection.files.length;
        this.deliver(entry);
      }
    } catch (error) {
      if (signal.aborted) return;
      this.drop(entry);
      this.tell(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
      this.reading = this.reading.filter((e) => e !== entry);
      this.onChange();
    }
  }

  /** The person chose a device for everything that is held. */
  sendHeld(peer: Peer): void {
    if (!this.choosing || !this.present(peer) || this.sentTo.has(peer.id)) return;
    this.sentTo.set(peer.id, peer);
    this.tell("");
    const entries = this.held;
    for (const entry of entries) entry.places.push({ peer, place: this.reserve(peer) });
    this.closeWhenAllHaveIt();
    for (const entry of entries) if (entry.selection) this.deliver(entry);
    this.onChange();
  }

  /** Lets go of one selection, or stops reading it. */
  remove(chosen: Chosen): void {
    this.drop(chosen as Entry);
    if (this.held.length === 0) this.close();
    this.tell("");
    this.onChange();
  }

  /** Lets go of all that is held. What was sent to a device stays in its line. */
  clear(): void {
    if (this.sentTo.size === 0) this.held.forEach((entry) => this.drop(entry));
    this.close();
    this.tell("");
    this.onChange();
  }

  private hold(entry: Entry): void {
    // Something new must not also go where the last selection was sent.
    if (this.sentTo.size > 0) this.close();
    this.held.push(entry);
  }

  private close(): void {
    this.held = [];
    this.sentTo.clear();
  }

  private closeWhenAllHaveIt(): void {
    if (this.sentTo.size > 0 && this.peers.length > 0 && this.peers.every((p) => this.sentTo.has(p.id))) this.close();
  }

  /** Hands a selection that is read to the lines it has a place in. */
  private deliver(entry: Entry): void {
    for (const { peer, place } of entry.places.splice(0)) {
      if (this.present(peer)) {
        place.fill(entry.selection!);
        continue;
      }
      place.release();
      if (!this.held.includes(entry)) this.hold(entry);
      this.sentTo.delete(peer.id);
      this.tell(`${peer.name} is no longer connected. Your selection is kept, so you can choose another device.`);
    }
  }

  private drop(entry: Entry): void {
    entry.abort.abort();
    for (const { place } of entry.places.splice(0)) place.release();
    this.held = this.held.filter((e) => e !== entry);
    this.reading = this.reading.filter((e) => e !== entry);
  }

  private present(peer: Peer): boolean {
    return this.peers.some((p) => p.id === peer.id);
  }
}
