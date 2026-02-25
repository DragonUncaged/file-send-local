// One transfer between two browsers over a WebRTC data channel. The server
// only relays the handshake; every byte of every file goes through here,
// device to device.
//
// On the channel, text messages are JSON control messages and binary
// messages are file content:
//
//   sender                          receiver
//   offer {name, files, size}  -->
//                              <--  accept | decline
//   dir {path}                 -->  (empty folders)
//   file {path, size}          -->
//   <binary chunks>            -->
//                              <--  ack {bytes}   (as chunks reach the disk)
//   end                        -->
//   ...
//   done                       -->
//                              <--  done          (everything is saved)
//
// Either side may send cancel or error {message} at any time.

import { safePath } from "./paths";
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
const CONNECT_TIMEOUT = 30_000;
/** Open transfers one page keeps; more offers than this are ignored. */
const MAX_ACTIVE = 20;

type Control =
  | { t: "offer"; name: string; files: number; size: number; single: boolean }
  | { t: "accept" | "decline" | "end" | "done" | "cancel" }
  | { t: "dir"; path: string }
  | { t: "file"; path: string; size: number }
  | { t: "ack"; bytes: number }
  | { t: "error"; message: string };

type Message = Control | ArrayBuffer;

type SignalData = { sid: string; sdp?: RTCSessionDescriptionInit; ice?: RTCIceCandidateInit };

/** One incoming file or empty folder, in the order the sender walks them. */
export type Entry = { path: string; size: number; dir: boolean; data: AsyncIterable<Uint8Array> };

export type Status =
  | "connecting"
  | "waiting" // sender: the receiver has not answered yet
  | "offered" // receiver: waiting for this device's answer
  | "transferring"
  | "done"
  | "declined"
  | "cancelled"
  | "failed";

const FINAL: Status[] = ["done", "declined", "cancelled", "failed"];

/** Creates outgoing transfers and turns incoming handshakes into transfers. */
export class Transfers {
  private active = new Map<string, Transfer>();

  constructor(
    private signaling: Signaling,
    private onTransfer: (transfer: Transfer) => void,
  ) {}

  send(peer: Peer, selection: Selection): void {
    void this.open("send", peer, randomId()).runSend(selection);
  }

  /** Handshake data from another device, relayed by the server. */
  handleSignal(from: Peer, data: unknown): void {
    const signal = data as Partial<SignalData> | null;
    if (!signal || typeof signal.sid !== "string") return;

    let transfer = this.active.get(`${from.id}:${signal.sid}`);
    if (!transfer) {
      // Only an offer starts a transfer, and only so many may be open.
      if (signal.sdp?.type !== "offer" || this.active.size >= MAX_ACTIVE) return;
      transfer = this.open("receive", from, signal.sid);
      void transfer.runReceive();
    }
    void transfer.handleSignal(signal);
  }

  private open(direction: Transfer["direction"], peer: Peer, sid: string): Transfer {
    const key = `${peer.id}:${sid}`;
    const transfer = new Transfer(direction, peer, sid, this.signaling, () => this.active.delete(key));
    this.active.set(key, transfer);
    this.onTransfer(transfer);
    return transfer;
  }
}

export class Transfer {
  status: Status = "connecting";
  name = "";
  files = 0;
  size = 0;
  single = false;
  /** Bytes the receiving side has saved so far. */
  bytes = 0;
  error = "";
  /** Called whenever anything above changes. */
  onChange: () => void = () => {};

  private pc: RTCPeerConnection;
  private channel?: RTCDataChannel;
  private pendingIce: RTCIceCandidateInit[] = [];
  private inbox = new Inbox();
  private chunkSize = SAFE_CHUNK;
  private sent = 0;
  private acked = 0;
  private connectTimer: ReturnType<typeof setTimeout>;
  /** Re-checks flow control; set while the sender is waiting for room. */
  private wake: () => void = () => {};
  private markOpen: () => void = () => {};
  private opened = new Promise<void>((resolve) => (this.markOpen = resolve));
  private abort: (reason: Error) => void = () => {};
  /** Rejects when the transfer ends early, so nothing waits forever. */
  private aborted = new Promise<never>((_, reject) => (this.abort = reject));

  constructor(
    readonly direction: "send" | "receive",
    readonly peer: Peer,
    private sid: string,
    private signaling: Signaling,
    private onClosed: () => void,
  ) {
    this.aborted.catch(() => {}); // observed through races only
    this.pc = new RTCPeerConnection({ iceServers: signaling.iceServers.map((urls) => ({ urls })) });
    this.pc.onicecandidate = (event) => {
      if (event.candidate) this.signal({ ice: event.candidate.toJSON() });
    };
    this.pc.ondatachannel = (event) => this.attach(event.channel);
    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === "failed") this.fail(new Error(`The connection to ${peer.name} was lost.`));
    };
    this.connectTimer = setTimeout(() => {
      this.fail(new Error(`Could not connect to ${peer.name}. Both devices need to be on the same network.`));
    }, CONNECT_TIMEOUT);
  }

  get finished(): boolean {
    return FINAL.includes(this.status);
  }

  // --- sending ---------------------------------------------------------

  async runSend(selection: Selection): Promise<void> {
    this.name = selection.name;
    this.files = selection.files.length;
    this.size = selection.size;
    this.single = selection.single;
    try {
      this.attach(this.pc.createDataChannel("transfer"));
      await this.pc.setLocalDescription(await this.pc.createOffer());
      this.signal({ sdp: this.pc.localDescription! });
      await Promise.race([this.opened, this.aborted]);

      this.say({ t: "offer", name: this.name, files: this.files, size: this.size, single: this.single });
      this.set("waiting");
      const answer = await this.control();
      if (answer.t === "decline") return this.end("declined");
      if (answer.t !== "accept") throw new Error("Unexpected reply to the offer.");

      this.set("transferring");
      for (const path of selection.dirs) this.say({ t: "dir", path });
      for (const { path, file } of selection.files) {
        this.say({ t: "file", path, size: file.size });
        await this.sendContent(path, file);
        this.say({ t: "end" });
      }
      this.say({ t: "done" });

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
        await this.roomToSend();
        const chunk = block.subarray(i, i + this.chunkSize);
        this.channel!.send(chunk);
        this.sent += chunk.length;
      }
    }
  }

  /** Backpressure: waits while the channel or the receiver is behind. */
  private async roomToSend(): Promise<void> {
    while (this.channel!.bufferedAmount > BUFFER_HIGH || this.sent - this.acked > WINDOW) {
      await Promise.race([new Promise<void>((resolve) => (this.wake = resolve)), this.aborted]);
    }
  }

  // --- receiving -------------------------------------------------------

  async runReceive(): Promise<void> {
    try {
      const offer = await this.control();
      if (offer.t !== "offer") throw new Error("Expected an offer first.");
      this.name = String(offer.name).slice(0, 200);
      this.files = Math.max(0, Math.floor(Number(offer.files)) || 0);
      this.size = Math.max(0, Number(offer.size) || 0);
      this.single = offer.single === true;
      this.set("offered");
    } catch (error) {
      this.fail(error);
    }
  }

  /**
   * Accepts the offer. save is handed the incoming entries one by one and
   * resolves once all of them are stored; each entry's data must be read to
   * its end before the next entry is requested.
   */
  async accept(save: (entries: AsyncIterable<Entry>) => Promise<void>): Promise<void> {
    if (this.status !== "offered") return;
    try {
      this.say({ t: "accept" });
      this.set("transferring");
      await save(this.entries());
      this.say({ t: "ack", bytes: this.bytes });
      this.say({ t: "done" });
      this.end("done");
    } catch (error) {
      this.fail(error);
    }
  }

  decline(): void {
    if (this.status !== "offered") return;
    this.say({ t: "decline" });
    this.end("declined");
  }

  private async *entries(): AsyncGenerator<Entry> {
    for (;;) {
      const message = await this.control();
      if (message.t === "done") return;
      if (message.t === "dir") {
        yield { path: safePath(String(message.path)), size: 0, dir: true, data: nothing() };
      } else if (message.t === "file") {
        const size = Number(message.size);
        yield { path: safePath(String(message.path)), size, dir: false, data: this.content(size) };
      } else {
        throw new Error("The sender broke the transfer protocol.");
      }
    }
  }

  private async *content(size: number): AsyncGenerator<Uint8Array> {
    let received = 0;
    for (;;) {
      const message = await this.inbox.next();
      if (message instanceof ArrayBuffer) {
        received += message.byteLength;
        if (received > size) throw new Error("A file arrived larger than announced.");
        yield new Uint8Array(message);
        // Back here means the chunk was consumed: count it and tell the
        // sender, which is what lets it send more.
        this.bytes += message.byteLength;
        if (this.bytes - this.acked >= ACK_EVERY) {
          this.acked = this.bytes;
          this.say({ t: "ack", bytes: this.bytes });
        }
        this.onChange();
      } else if (message.t === "end") {
        if (received !== size) throw new Error("A file arrived incomplete.");
        return;
      } else {
        throw new Error("The sender broke the transfer protocol.");
      }
    }
  }

  // --- both sides ------------------------------------------------------

  /** The user stopped the transfer. */
  cancel(): void {
    if (this.finished) return;
    this.say({ t: "cancel" });
    this.end("cancelled");
  }

  /** Handshake data for this transfer, relayed by the server. */
  async handleSignal(data: Partial<SignalData>): Promise<void> {
    try {
      if (data.sdp) {
        await this.pc.setRemoteDescription(data.sdp);
        if (data.sdp.type === "offer") {
          await this.pc.setLocalDescription(await this.pc.createAnswer());
          this.signal({ sdp: this.pc.localDescription! });
        }
        for (const ice of this.pendingIce.splice(0)) await this.pc.addIceCandidate(ice);
      } else if (data.ice) {
        // Candidates can overtake the description they belong to.
        if (this.pc.remoteDescription) await this.pc.addIceCandidate(data.ice);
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
    this.channel = channel;
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = BUFFER_LOW;
    channel.onopen = () => {
      clearTimeout(this.connectTimer);
      this.chunkSize = Math.min(MAX_CHUNK, this.pc.sctp?.maxMessageSize ?? SAFE_CHUNK);
      this.markOpen();
    };
    channel.onbufferedamountlow = () => this.wake();
    channel.onclose = () => this.fail(new Error(`${this.peer.name} disconnected.`));
    channel.onmessage = (event: MessageEvent<string | ArrayBuffer>) => this.receive(event.data);
  }

  private receive(data: string | ArrayBuffer): void {
    if (typeof data !== "string") return this.inbox.push(data);
    let message: Control;
    try {
      message = JSON.parse(data) as Control;
    } catch {
      return this.fail(new Error("Received a message that could not be read."));
    }
    // These must not wait in the queue behind file content.
    switch (message.t) {
      case "ack":
        if (this.direction !== "send") break;
        this.acked = this.bytes = Math.min(Number(message.bytes) || 0, this.sent);
        this.wake();
        this.onChange();
        break;
      case "cancel":
        this.end("cancelled", `${this.peer.name} cancelled the transfer.`);
        break;
      case "error":
        this.end("failed", String(message.message).slice(0, 300));
        break;
      default:
        this.inbox.push(message);
    }
  }

  /** The next control message; file content is not expected here. */
  private async control(): Promise<Control> {
    const message = await this.inbox.next();
    if (message instanceof ArrayBuffer) throw new Error("Received file content out of turn.");
    return message;
  }

  private say(message: Control): void {
    if (this.channel?.readyState === "open") this.channel.send(JSON.stringify(message));
  }

  private set(status: Status): void {
    this.status = status;
    this.onChange();
  }

  private fail(error: unknown): void {
    if (this.finished) return;
    const message = error instanceof Error ? error.message : String(error);
    this.say({ t: "error", message });
    this.end("failed", message);
  }

  private end(status: Status, error = ""): void {
    if (this.finished) return;
    this.status = status;
    this.error = error;
    clearTimeout(this.connectTimer);
    const reason = new Error(error || status);
    this.abort(reason);
    this.inbox.fail(reason);
    // Closing the channel still delivers what was just said; closing the
    // connection at once would cut that off.
    this.channel?.close();
    setTimeout(() => this.pc.close(), 1000);
    this.onClosed();
    this.onChange();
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

async function* nothing(): AsyncGenerator<Uint8Array> {}

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}
