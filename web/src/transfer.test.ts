import { afterEach, expect, test, vi } from "vitest";
import type { Signaling } from "./signaling";
import type { Selection } from "./source";
import { Transfer, Transfers, type Entry } from "./transfer";

class TestChannel {
  onmessage?: (event: { data: string | ArrayBuffer }) => void;
  onopen?: () => void;
  readyState = "open";
  bufferedAmount = 0;
  send = vi.fn<(data: string | Uint8Array) => void>();
  close = vi.fn();

  deliver(data: string | ArrayBuffer): void {
    this.onmessage?.({ data });
  }

  control(message: object): void {
    this.deliver(JSON.stringify(message));
  }
}

class TestConnection {
  ondatachannel?: (event: { channel: TestChannel }) => void;
  localDescription?: RTCSessionDescriptionInit;

  constructor(readonly channel: TestChannel) {}

  createDataChannel(): TestChannel {
    queueMicrotask(() => this.channel.onopen?.());
    return this.channel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer" };
  }

  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description;
  }

  async setRemoteDescription(): Promise<void> {}

  async addIceCandidate(): Promise<void> {}

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: "answer" };
  }

  close(): void {}
}

/** turns: whether the other page takes turns, as its half of the handshake says. */
function transfer(direction: "send" | "receive", selection?: Selection, turns = true) {
  const channel = new TestChannel();
  const connection = new TestConnection(channel);
  const closed = vi.fn();
  vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return connection; }));
  const signaling = { iceServers: [], signal: vi.fn() } as unknown as Signaling;
  const instance = new Transfer(direction, { id: "peer", name: "Peer", kind: "desktop" }, "id", signaling, () => {
    if (instance.finished) closed();
  }, selection);
  instance.takesTurns = turns;
  if (direction === "receive") {
    connection.ondatachannel?.({ channel });
    channel.onopen?.();
  }
  return { instance, channel, closed };
}

async function collect(entries: AsyncIterable<Entry>): Promise<Record<string, number[]>> {
  const saved: Record<string, number[]> = {};
  for await (const entry of entries) {
    const content: number[] = [];
    for await (const chunk of entry.data) content.push(...chunk);
    saved[entry.path] = content;
  }
  return saved;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Two ends that hear each other. */
function connected(selection: Selection, turns = true) {
  const receiver = transfer("receive", undefined, turns);
  const sender = transfer("send", selection, turns);
  sender.channel.send.mockImplementation((data) => {
    queueMicrotask(() => receiver.channel.deliver(typeof data === "string" ? data : new Uint8Array(data).buffer));
  });
  receiver.channel.send.mockImplementation((data) => {
    queueMicrotask(() => sender.channel.deliver(data as string));
  });
  const offered = receiver.instance.runReceive();
  sender.instance.offer(1);
  return { receiver, sender, offered };
}

test("receives both colliding files and a directory tree larger than the message window", async () => {
  const dirs = Array.from({ length: 300 }, (_, i) => `photos/empty-${i}`);
  const { receiver, sender, offered } = connected({
    name: "photos",
    dirs,
    files: [
      { path: "photos/a:b.jpg", file: new File([new Uint8Array([12])], "a:b.jpg") },
      { path: "photos/a_b.jpg", file: new File([new Uint8Array([34])], "a_b.jpg") },
    ],
    single: false,
    size: 2,
  });
  await offered;

  let saved: Record<string, number[]> = {};
  let startSaving: () => void = () => {};
  const ready = new Promise<void>((resolve) => { startSaving = resolve; });
  const saving = receiver.instance.accept(async (entries) => {
    await ready;
    saved = await collect(entries);
  });
  await vi.waitFor(() => expect(sender.instance.status).toBe("accepted"));
  sender.instance.start();
  // The offer, the start and one window of folders.
  await vi.waitFor(() => expect(sender.channel.send).toHaveBeenCalledTimes(258));
  expect(receiver.instance.status).toBe("transferring");
  startSaving();
  await saving;

  await vi.waitFor(() => expect(sender.instance.status).toBe("done"));
  expect(receiver.instance.status).toBe("done");
  expect(saved).toEqual({
    ...Object.fromEntries(dirs.map((dir) => [dir, []])),
    "photos/a_b.jpg": [12],
    "photos/a_b (2).jpg": [34],
  });
});

const three: Selection = {
  name: "three",
  dirs: [],
  files: ["a", "b", "c"].map((name) => ({ path: name, file: new File([name], name) })),
  single: false,
  size: 3,
};

test("an accepted transfer sends and saves nothing before its turn", async () => {
  const { receiver, sender, offered } = connected(three);
  await offered;
  const save = vi.fn(async (entries: AsyncIterable<Entry>) => { await collect(entries); });
  const saving = receiver.instance.accept(save);
  await vi.waitFor(() => expect(sender.instance.status).toBe("accepted"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(sender.channel.send).toHaveBeenCalledTimes(1); // the offer
  expect(receiver.instance.status).toBe("accepted");
  expect(save).not.toHaveBeenCalled();

  sender.instance.start();
  await saving;
  expect(receiver.instance.status).toBe("done");
});

test("counts a file on the sending side only once the receiver has acknowledged its end", async () => {
  const { instance, channel } = transfer("send", three);
  instance.offer(1);
  await vi.waitFor(() => expect(instance.status).toBe("waiting"));
  channel.control({ t: "accept" });
  await vi.waitFor(() => expect(instance.status).toBe("accepted"));
  instance.start();
  // Offer, start, three messages for each file and the end of all of it.
  await vi.waitFor(() => expect(channel.send).toHaveBeenCalledTimes(12));
  expect(instance.filesDone).toBe(0);
  for (const [frames, files] of [[2, 0], [3, 1], [8, 2], [9, 3]] as const) {
    channel.control({ t: "ack", bytes: files, frames });
    expect(instance.filesDone).toBe(files);
  }
  instance.cancel();
});

test("counts the files on the receiving side as they are saved", async () => {
  const { receiver, sender, offered } = connected(three);
  await offered;
  const counts: number[] = [];
  const saving = receiver.instance.accept(async (entries) => {
    for await (const entry of entries) {
      counts.push(receiver.instance.filesDone);
      for await (const chunk of entry.data) void chunk;
    }
  });
  await vi.waitFor(() => expect(sender.instance.status).toBe("accepted"));
  sender.instance.start();
  await saving;
  expect(counts).toEqual([0, 1, 2]);
  expect(receiver.instance.filesDone).toBe(3);
  await vi.waitFor(() => expect(sender.instance.status).toBe("done"));
  expect(sender.instance.filesDone).toBe(3);
});

test("a page from before there were turns gets no start message, and its content is taken right away", async () => {
  const { receiver, sender, offered } = connected(three, false);
  await offered;
  const saving = receiver.instance.accept(async (entries) => { await collect(entries); });
  expect(receiver.instance.status).toBe("transferring");
  await vi.waitFor(() => expect(sender.instance.status).toBe("accepted"));
  sender.instance.start();
  await saving;
  expect(receiver.instance.status).toBe("done");
  expect(sender.channel.send.mock.calls.map(([data]) => data)).not.toContain('{"t":"start"}');
});

test("an item taken out of the line leaves the other device too", async () => {
  const { receiver, sender, offered } = connected(three);
  await offered;
  sender.instance.remove();
  await vi.waitFor(() => expect(receiver.instance.status).toBe("removed"));
});

test("rejects file data while waiting for consent, even when sending an error fails", async () => {
  const { instance, channel, closed } = transfer("receive");
  const offered = instance.runReceive();
  channel.control({ t: "offer", name: "file", files: 1, dirs: 0, size: 1, single: true });
  await offered;

  channel.send.mockImplementation(() => { throw new Error("channel buffer full"); });
  channel.deliver(new ArrayBuffer(1));

  expect(instance.status).toBe("failed");
  expect(closed).toHaveBeenCalledOnce();
});

test("cannot complete an accepted selection with missing entries", async () => {
  const { instance, channel } = transfer("receive");
  const offered = instance.runReceive();
  channel.control({ t: "offer", name: "folder", files: 0, dirs: 2, size: 0, single: false });
  await offered;

  const saving = instance.accept(async (entries) => { await collect(entries); });
  channel.control({ t: "start" });
  channel.control({ t: "dir", path: "folder/empty" });
  channel.control({ t: "done" });
  await saving;

  expect(instance.status).toBe("failed");
  expect(instance.error).toMatch(/incomplete/);
});

test.each([false, true])("keeps the receive slot after opening only if a valid offer arrives (%s)", async (sendOffer) => {
  vi.useFakeTimers();
  try {
    const { instance, channel, closed } = transfer("receive");
    const receiving = instance.runReceive();
    if (sendOffer) channel.control({ t: "offer", name: "file", files: 1, dirs: 0, size: 1, single: true });

    await vi.advanceTimersByTimeAsync(30_000);
    await receiving;
    expect(instance.status).toBe(sendOffer ? "offered" : "failed");
    expect(closed).toHaveBeenCalledTimes(sendOffer ? 0 : 1);
    if (sendOffer) instance.decline();
  } finally {
    vi.useRealTimers();
  }
});

test("limits the unanswered offers from one peer, says so, and leaves room for others", () => {
  vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return new TestConnection(new TestChannel()); }));
  const signal = vi.fn();
  const pending: Transfer[] = [];
  const transfers = new Transfers({ iceServers: [], signal } as unknown as Signaling, (instance) => pending.push(instance));
  const first = { id: "first", name: "First peer", kind: "desktop" } as const;
  const second = { id: "second", name: "Second peer", kind: "desktop" } as const;
  const sdp = { type: "offer" };

  try {
    for (let i = 0; i < 13; i++) transfers.handleSignal(first, { sid: String(i), sdp });
    transfers.handleSignal(second, { sid: "second", sdp });
    expect(pending.map((instance) => instance.peer.id)).toEqual([...Array<string>(12).fill("first"), "second"]);
    expect(signal).toHaveBeenCalledExactlyOnceWith("first", { sid: "12", full: true });

    pending[0]!.cancel();
    transfers.handleSignal(first, { sid: "new", sdp });
    expect(pending.at(-1)?.peer.id).toBe("first");
    expect(pending).toHaveLength(14);
  } finally {
    for (const instance of pending) instance.cancel();
  }
});

test("an offer the other page has no room for fails in plain words", async () => {
  const { instance } = transfer("send", three);
  instance.offer(1);
  await instance.handleSignal({ sid: "id", full: true });
  expect(instance.status).toBe("failed");
  expect(instance.error).toMatch(/Peer has too many offers/);
});
