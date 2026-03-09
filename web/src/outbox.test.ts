import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { carriesFiles, destination, Outbox } from "./outbox";
import type { Peer } from "./signaling";
import type { Selection } from "./source";

const otter: Peer = { id: "1", name: "Quiet Otter", kind: "desktop" };
const heron: Peer = { id: "2", name: "Swift Heron", kind: "phone" };

function selection(name: string): Selection {
  return { name, files: [{ path: name, file: new File(["x"], name) }], dirs: [], size: 1, single: true };
}

describe("destination", () => {
  test.each<[string, Peer[], string | undefined, Peer | null]>([
    ["nobody there", [], undefined, null],
    ["the only device, anywhere on the page", [otter], undefined, otter],
    ["the only device, on its card", [otter], "1", otter],
    ["several devices, outside a card", [otter, heron], undefined, null],
    ["several devices, on a card", [otter, heron], "2", heron],
    // Not to the one that is left: the person aimed at somebody else.
    ["the card of a device that just left", [otter], "2", null],
  ])("%s", (_, peers, card, want) => {
    expect(destination(peers, card)).toBe(want);
  });
});

test("only a drag with files counts", () => {
  const drag = (...types: string[]) => ({ types }) as unknown as DataTransfer;
  expect(carriesFiles(drag("Files"))).toBe(true);
  expect(carriesFiles(drag("text/plain", "text/html"))).toBe(false);
  expect(carriesFiles(drag("text/uri-list"))).toBe(false);
  expect(carriesFiles(null)).toBe(false);
});

describe("Outbox", () => {
  const deliver = vi.fn<(peer: Peer, selection: Selection) => void>();
  const tell = vi.fn<(message: string) => void>();
  let outbox: Outbox;

  /** A read that finishes when told to. */
  function slowRead() {
    let finish!: (selection: Selection) => void;
    let fail!: (error: Error) => void;
    let found!: (files: number) => void;
    const done = new Promise<Selection>((resolve, reject) => ([finish, fail] = [resolve, reject]));
    return { read: (report: typeof found) => ((found = report), done), finish, fail, found: (n: number) => found(n) };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    outbox = new Outbox(deliver, () => {}, tell);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  test("sends to the given device", async () => {
    outbox.setPeers([otter]);
    const photo = selection("a.jpg");
    await outbox.add(otter, async () => photo);
    expect(deliver).toHaveBeenCalledExactlyOnceWith(otter, photo);
    expect(outbox.held).toBeNull();
  });

  test("holds a drop without a device, and never sends it on its own", async () => {
    const photo = selection("a.jpg");
    await outbox.add(null, async () => photo);
    outbox.setPeers([otter]);
    outbox.setPeers([]);
    outbox.setPeers([heron]);
    expect(deliver).not.toHaveBeenCalled();
    expect(outbox.held).toBe(photo);

    outbox.sendHeld(otter); // left in the meantime
    expect(outbox.held).toBe(photo);
    outbox.sendHeld(heron);
    expect(deliver).toHaveBeenCalledExactlyOnceWith(heron, photo);
    expect(outbox.held).toBeNull();
  });

  test("keeps the selection when its device leaves while it is read", async () => {
    outbox.setPeers([otter]);
    const slow = slowRead();
    const added = outbox.add(otter, slow.read);
    outbox.setPeers([heron]);
    slow.finish(selection("folder"));
    await added;
    expect(deliver).not.toHaveBeenCalled();
    expect(outbox.held?.name).toBe("folder");
    expect(tell).toHaveBeenLastCalledWith(expect.stringContaining("Quiet Otter is no longer connected"));
  });

  test("shows only a reading that takes a while", async () => {
    const slow = slowRead();
    const added = outbox.add(null, slow.read);
    expect(outbox.reading).toBeUndefined();
    vi.advanceTimersByTime(200);
    slow.found(42);
    expect(outbox.reading?.files).toBe(42);
    expect(outbox.choosing).toBe(true);
    slow.finish(selection("folder"));
    await added;
    expect(outbox.reading).toBeUndefined();
  });

  test("an empty or unreadable drop says so and leaves what is held", async () => {
    await outbox.add(null, async () => selection("kept"));
    await outbox.add(null, async () => ({ name: "0 files", files: [], dirs: [], size: 0, single: false }));
    expect(tell).toHaveBeenLastCalledWith(expect.stringContaining("Nothing to send"));
    await outbox.add(null, () => Promise.reject(new Error('Could not read "x".')));
    expect(tell).toHaveBeenLastCalledWith('Could not read "x".');
    expect(outbox.held?.name).toBe("kept");
  });

  test("an empty folder is something to send", async () => {
    outbox.setPeers([otter]);
    await outbox.add(otter, async () => ({ name: "empty", files: [], dirs: ["empty"], size: 0, single: false }));
    expect(deliver).toHaveBeenCalledOnce();
  });

  test("clear stops a reading first, then lets go of what is held", async () => {
    await outbox.add(null, async () => selection("kept"));
    const slow = slowRead();
    const added = outbox.add(null, slow.read);
    vi.advanceTimersByTime(200);
    outbox.clear();
    slow.finish(selection("stopped"));
    await added;
    expect(outbox.held?.name).toBe("kept");
    outbox.clear();
    expect(outbox.held).toBeNull();
  });

  test("a slow older drop does not replace a newer one", async () => {
    const slow = slowRead();
    const older = outbox.add(null, slow.read);
    await outbox.add(null, async () => selection("newer"));
    slow.finish(selection("older"));
    await older;
    expect(outbox.held?.name).toBe("newer");
  });
});
