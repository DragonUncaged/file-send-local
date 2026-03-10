// One transfer between two browsers over a WebRTC data channel. The server
// only relays the handshake; every byte of every file goes through here,
// device to device.
//
// On the channel, text messages are JSON control messages and binary
// messages are file content:
//
//   sender                          receiver
//   offer {name, files, dirs, size}  -->
//                              <--  accept | decline
//   start                      -->  (its turn has come, see queue.ts)
//   dir {path}                 -->  (empty folders)
//   file {path, size}          -->
//   <binary chunks>            -->
//                              <--  ack {bytes, frames}   (as chunks reach the disk)
//   end                        -->
//   ...
//   done                       -->
//                              <--  done          (everything is saved)
//
// Either side may send cancel or error {message} at any time.
//
// Both sides say in the handshake that they take turns. A page that was
// opened before there were turns does not. It gets no start message and
// sends, or expects, content right after the accept.

import { ReceivePaths, wellFormed } from "./paths";
import { MAX_OFFERS, Queue, type Item } from "./queue";
import type { Peer, Signaling } from "./signaling";
import type { Selection } from "./source";

/** 16 KiB always fits in one message; larger only if the other side says so. */
const SAFE_CHUNK = 16 * 1024;
const MAX_CHUNK = 64 * 1024;
/** How much of a file is read into memory at a time. */
const READ_BLOCK = 1024 * 1024;
/** Stop handing chunks to the channel above this, resume below LOW. */
const BUFFER_HIGH = 1024 * 1024;
const BUFFER_LOW = 256 * 1024;
/**
 * The most the sender runs ahead of what the receiver has saved. The channel
 * delivers as fast as the network allows, so without this a receiver with a
 * slow disk would pile the difference up in memory.
 */
const WINDOW = 16 * 1024 * 1024;
const ACK_EVERY = 1024 * 1024;
const FRAME_WINDOW = 256;
const ACK_FRAMES = 32;
const MAX_CONTROL_LENGTH = MAX_CHUNK;
const CONNECT_TIMEOUT = 30_000;
const CLOSE_TIMEOUT = 10_000;
/**
 * Unanswered offers this page holds, from one device and from all of them.
 * A page that follows the queue stays below the first; it leaves some room
 * for an offer that arrives just before the end of an earlier one.
 */
const MAX_PENDING_PER_PEER = MAX_OFFERS + 4;
const MAX_PENDING = 50;

type Control =
  | { t: "offer"; name: string; files: number; dirs: number; size: number; single: boolean }
  | { t: "accept" | "decline" | "start" | "end" | "done" }
  | { t: "cancel"; removed?: boolean }
  | { t: "dir"; path: string }
  | { t: "file"; path: string; size: number }
  | { t: "ack"; bytes: number; frames: number }
  | { t: "error"; message: string };

type Message = Control | ArrayBuffer;

type SignalData = {
  sid: string;
  sdp?: RTCSessionDescriptionInit;
  ice?: RTCIceCandidateInit;
  /** Comes with the description: this page takes turns. */
  turns?: boolean;
  /** Comes with an offer: its place among all that its page sends. */
  place?: number;
  /** This page has too many unanswered offers already. */
  full?: boolean;
};

/** One incoming file or empty folder, in the order the sender walks them. */
export type Entry = { path: string; size: number; dir: boolean; data: AsyncIterable<Uint8Array> };

export type Status =
  | "queued" // sender: not offered yet
  | "connecting"
  | "waiting" // sender: the receiver has not answered yet
  | "offered" // receiver: waiting for this device's answer
  | "accepted" // waiting for its turn
  | "transferring"
  | "done"
  | "declined"
  | "cancelled"
  | "failed"
  | "removed"; // gone from both devices, nothing left to say about it

const FINAL: Status[] = ["done", "declined", "cancelled", "failed", "removed"];

/** Creates outgoing transfers and turns incoming handshakes into transfers. */
export class Transfers {
  readonly queue = new Queue<Transfer>();
  private active = new Map<string, Transfer>();

  constructor(
    private signaling: Signaling,
    private onTransfer: (transfer: Transfer) => void,
  ) {}

  /** Takes a place in the line to a device; fill it once the selection is read. */
  reserve(peer: Peer): Place {
    const place = this.queue.reserve(peer);
    return {
      fill: (selection) => {
        const transfer = this.open("send", peer, randomId(), selection);
        place.fill(transfer);
        this.onTransfer(transfer);
      },
      release: place.release,
    };
  }

  /** Handshake data from another device, relayed by the server. */
  handleSignal(from: Peer, data: unknown): void {
    const signal = data as Partial<SignalData> | null;
    if (!signal || typeof signal.sid !== "string") return;

    let transfer = this.active.get(`${from.id}:${signal.sid}`);
    if (!transfer) {
      // Only an offer starts a transfer, and only so many may wait for an answer.
      if (signal.sdp?.type !== "offer") return;
      const pending = [...this.active.values()].filter(
        (t) => t.direction === "receive" && (t.status === "connecting" || t.status === "offered"),
      );
      if (pending.length >= MAX_PENDING || pending.filter((t) => t.peer.id === from.id).length >= MAX_PENDING_PER_PEER) {
        this.signaling.signal(from.id, { sid: signal.sid, full: true } satisfies SignalData);
        return;
      }
      transfer = this.open("receive", from, signal.sid);
      this.queue.receive(transfer, Number.isFinite(signal.place) ? signal.place : undefined);
      this.onTransfer(transfer);
      void transfer.runReceive();
    }
    void transfer.handleSignal(signal);
  }

  private open(direction: Transfer["direction"], peer: Peer, sid: string, selection?: Selection): Transfer {
    const key = `${peer.id}:${sid}`;
    const transfer = new Transfer(direction, peer, sid, this.signaling, () => {
      if (transfer.finished) this.active.delete(key);
      this.queue.changed(transfer);
    }, selection);
    this.active.set(key, transfer);
    return transfer;
  }
}

export type Place = { fill(selection: Selection): void; release(): void };

export class Transfer implements Item {
  status: Status;
  name = "";
  files = 0;
  size = 0;
  single = false;
  /** Bytes and files the receiving side has saved so far. */
  bytes = 0;
  filesDone = 0;
  /** How long the content took, in milliseconds, without any waiting before it. */
  duration = 0;
  error = "";
  takesTurns: boolean | undefined;
  connected = false;
  lost = false;
  /** Called whenever anything above changes. */
  onChange: () => void = () => {};

  private pc?: RTCPeerConnection;
  private channel?: RTCDataChannel;
  private pendingIce: RTCIceCandidateInit[] = [];
  private inbox = new Inbox();
  private chunkSize = SAFE_CHUNK;
  private sent = 0;
  private sentFrames = 0;
  private acked = 0;
  private ackedFrames = 0;
  private consumedFrames = 0;
  /** Sender: which frame ends each file that is not saved yet. */
  private fileEnds: number[] = [];
  private startedAt = 0;
  private receivedFrames = 0;
  private receivedBytes = 0;
  private announcedBytes = 0;
  private receivedFiles = 0;
  private receivedDirs = 0;
  private dirs = 0;
  private remaining: number | undefined;
  private entriesCompleted = false;
  private expecting?: "offer" | "answer" | "start" | "entries" | "saved";
  private connectTimer?: ReturnType<typeof setTimeout>;
  /** Re-checks flow control; set while the sender is waiting for room. */
  private wake?: () => void;
  private markOpen: () => void = () => {};
  private opened = new Promise<void>((resolve) => (this.markOpen = resolve));
  private markStarted: () => void = () => {};
  private started = new Promise<void>((resolve) => (this.markStarted = resolve));
  private lifetime = new AbortController();
  /** Rejects when the transfer ends early, so nothing waits forever. */
  private aborted = new Promise<never>((_, reject) => {
    const { signal } = this.lifetime;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

  constructor(
    readonly direction: "send" | "receive",
    readonly peer: Peer,
    private sid: string,
    private signaling: Signaling,
    /** Keeps the queue up to date; hears of a change before onChange does. */
    private onStep: () => void,
    private selection?: Selection,
  ) {
    this.aborted.catch(() => {}); // observed through races only
    if (selection) {
      this.status = "queued";
      this.name = selection.name;
      this.files = selection.files.length;
      this.dirs = selection.dirs.length;
      this.size = selection.size;
      this.single = selection.single;
    } else {
      this.status = "connecting";
      this.expecting = "offer";
      this.connect();
    }
  }

  private connect(): RTCPeerConnection {
    const { peer, signaling } = this;
    const pc = new RTCPeerConnection({ iceServers: signaling.iceServers.map((urls) => ({ urls })) });
    this.pc = pc;
    pc.onicecandidate = (event) => {
      if (event.candidate) this.signal({ ice: event.candidate.toJSON() });
    };
    pc.ondatachannel = (event) => this.attach(event.channel);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") this.lose(`The connection to ${peer.name} was lost.`);
    };
    this.connectTimer = setTimeout(() => {
      this.lose(`Could not start a transfer with ${peer.name}. Check that both devices are on the same network.`);
    }, CONNECT_TIMEOUT);
    return pc;
  }

  get finished(): boolean {
    return FINAL.includes(this.status);
  }

  // --- sending ---------------------------------------------------------

  offer(place: number): void {
    if (this.status !== "queued") return;
    this.set("connecting");
    void this.runSend(this.selection!, place);
  }

  start(): void {
    if (this.status !== "accepted") return;
    this.begin();
    this.markStarted();
  }

  private async runSend(selection: Selection, place: number): Promise<void> {
    try {
      const pc = this.connect();
      this.attach(pc.createDataChannel("transfer"));
      await pc.setLocalDescription(await pc.createOffer());
      this.signal({ sdp: pc.localDescription!, turns: true, place });
      await Promise.race([this.opened, this.aborted]);

      this.expecting = "answer";
      this.set("waiting");
      this.say({ t: "offer", name: this.name, files: this.files, dirs: this.dirs, size: this.size, single: this.single });
      const answer = await this.control();
      if (answer.t === "decline") return this.end("declined");
      if (answer.t !== "accept") throw new Error("Unexpected reply to the offer.");

      this.set("accepted");
      await Promise.race([this.started, this.aborted]);
      if (this.takesTurns) this.say({ t: "start" });
      for (const path of selection.dirs) await this.sendFrame({ t: "dir", path });
      for (const { path, file } of selection.files) {
        await this.sendFrame({ t: "file", path, size: file.size });
        await this.sendContent(path, file);
        await this.sendFrame({ t: "end" });
        this.fileEnds.push(this.sentFrames);
      }
      await this.sendFrame({ t: "done" });

      // Done only once the receiver says everything is saved.
      if ((await this.control()).t !== "done") throw new Error("Unexpected reply at the end.");
      this.end("done");
    } catch (error) {
      this.fail(error);
    }
  }

  private async sendContent(path: string, file: File): Promise<void> {
    for (let offset = 0; offset < file.size; offset += READ_BLOCK) {
      let block: Uint8Array<ArrayBuffer>;
      try {
        block = new Uint8Array(await file.slice(offset, offset + READ_BLOCK).arrayBuffer());
      } catch {
        throw new Error(`Could not read "${path}". It may have been moved or changed.`);
      }
      for (let i = 0; i < block.length; i += this.chunkSize) {
        await this.sendFrame(block.subarray(i, i + this.chunkSize));
      }
    }
  }

  private async sendFrame(frame: Control | Uint8Array<ArrayBuffer>): Promise<void> {
    const bytes = frame instanceof Uint8Array ? frame.byteLength : 0;
    while (this.channel!.bufferedAmount > BUFFER_HIGH ||
           this.sent - this.acked + bytes > WINDOW ||
           this.sentFrames - this.ackedFrames >= FRAME_WINDOW) {
      await this.waitForRoom();
    }
    this.lifetime.signal.throwIfAborted();
    if (frame instanceof Uint8Array) this.channel!.send(frame);
    else {
      if (frame.t === "done") this.expecting = "saved";
      this.say(frame);
    }
    this.sent += bytes;
    this.sentFrames++;
  }

  private waitForRoom(): Promise<void> {
    const { signal } = this.lifetime;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.wake = undefined;
        reject(signal.reason);
      };
      this.wake = () => {
        this.wake = undefined;
        signal.removeEventListener("abort", abort);
        resolve();
      };
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  // --- receiving -------------------------------------------------------

  async runReceive(): Promise<void> {
    try {
      const offer = await this.control();
      if (offer.t !== "offer") throw new Error("Expected an offer first.");
      if (typeof offer.name !== "string" || !count(offer.files) || !count(offer.dirs) ||
          !count(offer.size) || typeof offer.single !== "boolean" ||
          (offer.files === 0 && (offer.dirs === 0 || offer.size !== 0)) ||
          (offer.single && (offer.files !== 1 || offer.dirs !== 0))) {
        throw new Error("Received an invalid transfer offer.");
      }
      clearTimeout(this.connectTimer);
      this.name = Array.from(wellFormed(offer.name)).slice(0, 200).join("");
      this.files = offer.files;
      this.dirs = offer.dirs;
      this.size = offer.size;
      this.single = offer.single;
      this.set("offered");
    } catch (error) {
      this.fail(error);
    }
  }

  /**
   * Accepts the offer. save is called when the transfer's turn has come. It
   * is handed the incoming entries one by one and resolves once all of them
   * are stored; each entry's data must be read to its end before the next
   * entry is requested.
   */
  async accept(save: (entries: AsyncIterable<Entry>, signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.status !== "offered") return;
    try {
      this.expecting = this.takesTurns ? "start" : "entries";
      this.set("accepted");
      this.say({ t: "accept" });
      if (!this.takesTurns) this.start();
      await Promise.race([this.started, this.aborted]);
      await save(this.entries(), this.lifetime.signal);
      if (!this.entriesCompleted) throw new Error("The transfer was not fully saved.");
      this.acknowledge();
      this.say({ t: "done" });
      this.end("done");
    } catch (error) {
      this.fail(error);
    }
  }

  decline(): void {
    if (this.status !== "offered") return;
    this.end("declined", "", { t: "decline" });
  }

  private async *entries(): AsyncGenerator<Entry> {
    const paths = new ReceivePaths();
    for (;;) {
      const message = await this.control();
      if (message.t === "done") {
        this.entriesCompleted = true;
        this.consumed();
        return;
      }
      if (message.t === "dir") {
        yield { path: paths.allocate(message.path, true), size: 0, dir: true, data: nothing() };
        this.consumed();
      } else if (message.t === "file") {
        const path = paths.allocate(message.path, false);
        this.consumed();
        yield { path, size: message.size, dir: false, data: this.content() };
        this.filesDone++;
        this.onChange();
      } else {
        throw new Error("The sender broke the transfer protocol.");
      }
    }
  }

  private async *content(): AsyncGenerator<Uint8Array> {
    for (;;) {
      const message = await this.inbox.next();
      if (message instanceof ArrayBuffer) {
        yield new Uint8Array(message);
        this.bytes += message.byteLength;
        this.consumed();
        this.onChange();
      } else if (message.t === "end") {
        this.consumed();
        return;
      } else {
        throw new Error("The sender broke the transfer protocol.");
      }
    }
  }

  private consumed(): void {
    this.consumedFrames++;
    if (this.consumedFrames - this.ackedFrames >= ACK_FRAMES || this.bytes - this.acked >= ACK_EVERY) {
      this.acknowledge();
    }
  }

  private acknowledge(): void {
    this.say({ t: "ack", bytes: this.bytes, frames: this.consumedFrames });
    this.acked = this.bytes;
    this.ackedFrames = this.consumedFrames;
  }

  // --- both sides ------------------------------------------------------

  /** The user stopped the transfer. */
  cancel(): void {
    this.end("cancelled", "", { t: "cancel" });
  }

  /** The user took it out of the line; it goes away on the other device too. */
  remove(): void {
    this.end("removed", "", { t: "cancel", removed: true });
  }

  vanish(): void {
    this.lost = true;
    if (this.finished) this.status = "removed";
    else this.remove();
  }

  lose(reason = `${this.peer.name} disconnected.`): void {
    if (this.finished) return;
    this.lost = true;
    this.fail(new Error(reason));
  }

  explain(error: string): void {
    this.error = error;
    this.onChange();
  }

  /** The content starts now, on both sides. */
  private begin(): void {
    this.startedAt = performance.now();
    this.set("transferring");
  }

  /** Handshake data for this transfer, relayed by the server. */
  async handleSignal(data: Partial<SignalData>): Promise<void> {
    const { pc } = this;
    if (!pc || this.finished) return;
    try {
      if (data.full && this.status === "connecting") {
        throw new Error(`${this.peer.name} has too many offers to answer already. Try again later.`);
      }
      if (data.sdp) {
        this.takesTurns = data.turns === true;
        this.onStep();
        await pc.setRemoteDescription(data.sdp);
        if (data.sdp.type === "offer") {
          await pc.setLocalDescription(await pc.createAnswer());
          this.signal({ sdp: pc.localDescription!, turns: true });
        }
        for (const ice of this.pendingIce.splice(0)) await pc.addIceCandidate(ice);
      } else if (data.ice) {
        // Candidates can overtake the description they belong to.
        if (pc.remoteDescription) await pc.addIceCandidate(data.ice);
        else this.pendingIce.push(data.ice);
      }
    } catch (error) {
      this.fail(error);
    }
  }

  private signal(data: Omit<SignalData, "sid">): void {
    this.signaling.signal(this.peer.id, { sid: this.sid, ...data });
  }

  private attach(channel: RTCDataChannel): void {
    if (this.channel || this.finished) {
      channel.close();
      return;
    }
    this.channel = channel;
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = BUFFER_LOW;
    channel.onopen = () => {
      if (this.direction === "send") clearTimeout(this.connectTimer);
      this.connected = true;
      this.chunkSize = Math.min(MAX_CHUNK, this.pc?.sctp?.maxMessageSize || SAFE_CHUNK);
      this.markOpen();
    };
    channel.onbufferedamountlow = () => this.wake?.();
    channel.onclose = () => this.lose();
    channel.onmessage = (event: MessageEvent<string | ArrayBuffer>) => this.receive(event.data);
  }

  private receive(data: string | ArrayBuffer): void {
    if (this.finished) return;
    try {
      if (data instanceof ArrayBuffer) return this.receiveFrame(data);
      if (typeof data !== "string" || data.length > MAX_CONTROL_LENGTH) throw new Error("Invalid control message.");
      const message = JSON.parse(data) as Control | null;
      if (!message || typeof message.t !== "string") throw new Error("Invalid control message.");
      switch (message.t) {
        case "ack":
          if (this.direction !== "send" || this.status !== "transferring" ||
              !count(message.bytes) || message.bytes < this.acked || message.bytes > this.sent ||
              !count(message.frames) || message.frames < this.ackedFrames || message.frames > this.sentFrames) {
            throw new Error("Invalid acknowledgment.");
          }
          this.acked = this.bytes = message.bytes;
          this.ackedFrames = message.frames;
          while (this.fileEnds.length > 0 && this.fileEnds[0]! <= message.frames) {
            this.fileEnds.shift();
            this.filesDone++;
          }
          this.wake?.();
          this.onChange();
          return;
        case "cancel":
          if (message.removed === true && this.status !== "transferring") return this.end("removed");
          return this.end("cancelled", `${this.peer.name} cancelled the transfer.`);
        case "error":
          return this.end("failed", String(message.message).slice(0, 300));
      }
      if (this.expecting === "start" && message.t === "start") {
        this.expecting = "entries"; // content may follow before anything else runs
        return this.start();
      }
      if (this.expecting === "entries") return this.receiveFrame(message);
      if (!(this.expecting === "offer" && message.t === "offer") &&
          !(this.expecting === "answer" && (message.t === "accept" || message.t === "decline")) &&
          !(this.expecting === "saved" && message.t === "done")) {
        throw new Error("Received a message out of turn.");
      }
      this.expecting = undefined;
      this.inbox.push(message);
    } catch (error) {
      this.fail(error);
    }
  }

  private receiveFrame(message: Message): void {
    if (this.expecting !== "entries") throw new Error("Received file content out of turn.");
    if (++this.receivedFrames - this.ackedFrames > FRAME_WINDOW) {
      throw new Error("The sender exceeded the message window.");
    }

    if (message instanceof ArrayBuffer) {
      const bytes = message.byteLength;
      if (this.remaining === undefined || bytes === 0 || bytes > MAX_CHUNK || bytes > this.remaining) {
        throw new Error("Received unexpected file content.");
      }
      this.receivedBytes += bytes;
      if (this.receivedBytes - this.acked > WINDOW) throw new Error("The sender exceeded the byte window.");
      this.remaining -= bytes;
    } else if (message.t === "end") {
      if (this.remaining !== 0) throw new Error("A file arrived incomplete.");
      this.remaining = undefined;
    } else {
      if (this.remaining !== undefined) throw new Error("A file arrived incomplete.");
      this.receiveEntry(message);
    }
    this.inbox.push(message);
  }

  private receiveEntry(message: Control): void {
    switch (message.t) {
      case "done":
        if (this.receivedFiles !== this.files || this.receivedDirs !== this.dirs || this.receivedBytes !== this.size) {
          throw new Error("The selection arrived incomplete.");
        }
        this.expecting = undefined;
        return;
      case "dir":
        if (typeof message.path !== "string" || ++this.receivedDirs > this.dirs) break;
        return;
      case "file":
        if (typeof message.path !== "string" || !count(message.size) ||
            (this.single && message.path.includes("/")) ||
            ++this.receivedFiles > this.files || message.size > this.size - this.announcedBytes) break;
        this.remaining = message.size;
        this.announcedBytes += message.size;
        return;
    }
    throw new Error("Received an unexpected entry.");
  }

  /** The next control message; file content is not expected here. */
  private async control(): Promise<Control> {
    const message = await this.inbox.next();
    if (message instanceof ArrayBuffer) throw new Error("Received file content out of turn.");
    return message;
  }

  private say(message: Control): void {
    if (this.channel?.readyState !== "open") throw new Error("The transfer channel is closed.");
    this.channel.send(JSON.stringify(message));
  }

  private set(status: Status): void {
    this.status = status;
    this.onStep();
    this.onChange();
  }

  private fail(error: unknown): void {
    if (this.finished) return;
    const message = error instanceof Error ? error.message : String(error);
    this.end("failed", message, { t: "error", message: message.slice(0, 300) });
  }

  private end(status: Status, error = "", notice?: Control): void {
    if (this.finished) return;
    try {
      if (notice) this.say(notice);
    } catch {
      return;
    } finally {
      if (this.status === "transferring") this.duration = performance.now() - this.startedAt;
      this.status = status;
      this.error = error;
      this.selection = undefined;
      clearTimeout(this.connectTimer);
      const reason = new Error(error || status);
      this.lifetime.abort(reason);
      this.inbox.fail(reason);
      // Closing the channel still delivers what is on its way, which can be a
      // megabyte of content before the notice; closing the connection at once
      // would cut that off.
      const disconnect = () => this.pc?.close();
      if (this.channel && this.channel.readyState !== "closed") {
        this.channel.onclose = disconnect;
        this.channel.close();
        setTimeout(disconnect, CLOSE_TIMEOUT);
      } else {
        disconnect();
      }
      this.onStep();
      this.onChange();
    }
  }
}

/** Messages from the other side, handed out in order to whoever asks next. */
class Inbox {
  private queue: Message[] = [];
  private waiting?: { resolve: (message: Message) => void; reject: (error: Error) => void };
  private error?: Error;

  push(message: Message): void {
    if (this.error) return;
    if (this.waiting) {
      const { resolve } = this.waiting;
      this.waiting = undefined;
      resolve(message);
    } else {
      this.queue.push(message);
    }
  }

  /** Ends the stream: what is queued is dropped and every read rejects. */
  fail(error: Error): void {
    if (this.error) return;
    this.error = error;
    this.queue = [];
    this.waiting?.reject(error);
    this.waiting = undefined;
  }

  next(): Promise<Message> {
    if (this.error) return Promise.reject(this.error);
    const message = this.queue.shift();
    if (message !== undefined) return Promise.resolve(message);
    return new Promise((resolve, reject) => (this.waiting = { resolve, reject }));
  }
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

async function* nothing(): AsyncGenerator<Uint8Array> {}

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}
