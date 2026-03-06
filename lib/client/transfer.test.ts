import { afterEach, expect, test, vi } from "vitest";
import type { Signaling } from "./signaling";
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

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: "answer" };
  }

  close(): void {}
}

function transfer(direction: "send" | "receive") {
  const channel = new TestChannel();
  const connection = new TestConnection(channel);
  const closed = vi.fn();
  vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return connection; }));
  const signaling = { iceServers: [], signal: vi.fn() } as unknown as Signaling;
  const instance = new Transfer(direction, { id: "peer", name: "Peer", kind: "desktop" }, "id", signaling, closed);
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

test("receives both colliding files and a directory tree larger than the message window", async () => {
  const receiver = transfer("receive");
  const sender = transfer("send");
  sender.channel.send.mockImplementation((data) => {
    queueMicrotask(() => receiver.channel.deliver(typeof data === "string" ? data : new Uint8Array(data).buffer));
  });
  receiver.channel.send.mockImplementation((data) => {
    queueMicrotask(() => sender.channel.deliver(data as string));
  });

  const dirs = Array.from({ length: 300 }, (_, i) => `photos/empty-${i}`);
  const offered = receiver.instance.runReceive();
  const sending = sender.instance.runSend({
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
  await vi.waitFor(() => expect(sender.channel.send).toHaveBeenCalledTimes(257));
  expect(receiver.instance.status).toBe("transferring");
  startSaving();
  await saving;
  await sending;

  expect(sender.instance.status).toBe("done");
  expect(receiver.instance.status).toBe("done");
  expect(saved).toEqual({
    ...Object.fromEntries(dirs.map((dir) => [dir, []])),
    "photos/a_b.jpg": [12],
    "photos/a_b (2).jpg": [34],
  });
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

test("limits the pending offers from one peer and leaves room for others", () => {
  vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return new TestConnection(new TestChannel()); }));
  const signaling = { iceServers: [], signal: vi.fn() } as unknown as Signaling;
  const pending: Transfer[] = [];
  const transfers = new Transfers(signaling, (instance) => pending.push(instance));
  const first = { id: "first", name: "First peer", kind: "desktop" } as const;
  const second = { id: "second", name: "Second peer", kind: "desktop" } as const;
  const offer = { type: "offer" };

  try {
    for (let i = 0; i < 21; i++) transfers.handleSignal(first, { sid: String(i), sdp: offer });
    transfers.handleSignal(second, { sid: "second", sdp: offer });
    expect(pending.map((instance) => instance.peer.id)).toEqual(["first", "first", "second"]);

    pending[0]!.cancel();
    transfers.handleSignal(first, { sid: "new", sdp: offer });
    expect(pending.at(-1)?.peer.id).toBe("first");
    expect(pending).toHaveLength(4);
  } finally {
    for (const instance of pending) instance.cancel();
  }
});
