import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { carriesFiles, destination, Outbox } from "./outbox";
import type { Peer } from "./signaling";
import type { Selection } from "./source";
import type { Place } from "./transfer";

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
  const release = vi.fn();
  const reserve = vi.fn<(peer: Peer) => Place>((peer) => ({ fill: (selection) => deliver(peer, selection), release }));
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

  const waiting = () => outbox.waiting.map((w) => w.selection?.name ?? "reading");
  const sent = () => deliver.mock.calls.map(([peer, { name }]) => `${name} to ${peer.name}`);

  beforeEach(() => {
    vi.useFakeTimers();
    outbox = new Outbox(reserve, () => {}, tell);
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
    expect(outbox.choosing).toBe(false);
  });

  test("holds a drop without a device, and never sends it on its own", async () => {
    await outbox.add(null, async () => selection("a.jpg"));
    outbox.setPeers([otter]);
    outbox.setPeers([]);
    outbox.setPeers([heron]);
    expect(deliver).not.toHaveBeenCalled();
    expect(waiting()).toEqual(["a.jpg"]);

    outbox.sendHeld(otter); // left in the meantime
    expect(waiting()).toEqual(["a.jpg"]);
    outbox.sendHeld(heron);
    expect(sent()).toEqual(["a.jpg to Swift Heron"]);
    expect(outbox.choosing).toBe(false); // the only device has it
  });

  test("keeps the selection when its device leaves while it is read", async () => {
    outbox.setPeers([otter]);
    const slow = slowRead();
    const added = outbox.add(otter, slow.read);
    outbox.setPeers([heron]);
    slow.finish(selection("folder"));
    await added;
    expect(deliver).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(waiting()).toEqual(["folder"]);
    expect(tell).toHaveBeenLastCalledWith(expect.stringContaining("Quiet Otter is no longer connected"));
  });

  test("shows only a reading that takes a while", async () => {
    const slow = slowRead();
    const added = outbox.add(null, slow.read);
    expect(outbox.choosing).toBe(false);
    vi.advanceTimersByTime(200);
    slow.found(42);
    expect(outbox.waiting[0]?.files).toBe(42);
    expect(outbox.choosing).toBe(true);
    slow.finish(selection("folder"));
    await added;
    expect(waiting()).toEqual(["folder"]);
  });

  test("takes its place in the line when the reading starts", async () => {
    outbox.setPeers([otter]);
    const slow = slowRead();
    const added = outbox.add(otter, slow.read);
    expect(reserve).toHaveBeenCalledExactlyOnceWith(otter);
    expect(outbox.onTheirWay).toEqual([]);
    vi.advanceTimersByTime(200);
    expect(outbox.onTheirWay[0]?.places[0]?.peer).toBe(otter);
    outbox.remove(outbox.onTheirWay[0]!);
    expect(release).toHaveBeenCalledOnce();
    slow.finish(selection("stopped"));
    await added;
    expect(deliver).not.toHaveBeenCalled();
  });

  test("an empty or unreadable drop says so and leaves what is held", async () => {
    await outbox.add(null, async () => selection("kept"));
    await outbox.add(null, async () => ({ name: "0 files", files: [], dirs: [], size: 0, single: false }));
    expect(tell).toHaveBeenLastCalledWith(expect.stringContaining("Nothing to send"));
    await outbox.add(null, () => Promise.reject(new Error('Could not read "x".')));
    expect(tell).toHaveBeenLastCalledWith('Could not read "x".');
    expect(waiting()).toEqual(["kept"]);
  });

  test("an empty or unreadable drop gives its place in the line back", async () => {
    outbox.setPeers([otter]);
    await outbox.add(otter, () => Promise.reject(new Error('Could not read "x".')));
    expect(release).toHaveBeenCalledOnce();
  });

  test("an empty folder is something to send", async () => {
    outbox.setPeers([otter]);
    await outbox.add(otter, async () => ({ name: "empty", files: [], dirs: ["empty"], size: 0, single: false }));
    expect(deliver).toHaveBeenCalledOnce();
  });

  describe("several selections", () => {
    test("are kept side by side in the order they were added, and each can be removed", async () => {
      const slow = slowRead();
      const added = outbox.add(null, slow.read);
      await outbox.add(null, async () => selection("b"));
      await outbox.add(null, async () => selection("c"));
      vi.advanceTimersByTime(200);
      expect(waiting()).toEqual(["reading", "b", "c"]);
      outbox.remove(outbox.waiting[1]!);
      slow.finish(selection("a"));
      await added;
      expect(waiting()).toEqual(["a", "c"]);
      outbox.clear();
      expect(waiting()).toEqual([]);
    });

    test("all go to the chosen device, one that is still read as soon as it is", async () => {
      outbox.setPeers([otter, heron]);
      const slow = slowRead();
      const added = outbox.add(null, slow.read);
      await outbox.add(null, async () => selection("b"));
      outbox.sendHeld(heron);
      expect(sent()).toEqual(["b to Swift Heron"]);
      outbox.sendHeld(otter);
      slow.finish(selection("a"));
      await added;
      expect(sent()).toEqual(["b to Swift Heron", "b to Quiet Otter", "a to Swift Heron", "a to Quiet Otter"]);
      expect(reserve).toHaveBeenCalledTimes(4);
    });
  });

  describe("one selection to several devices", () => {
    const fox: Peer = { id: "3", name: "Merry Fox", kind: "tablet" };

    beforeEach(async () => {
      outbox.setPeers([otter, heron]);
      await outbox.add(null, async () => selection("a"));
      outbox.sendHeld(heron);
    });

    test("goes to the first at once and stays for the others, until all have it", () => {
      expect(sent()).toEqual(["a to Swift Heron"]);
      expect(outbox.goingTo).toEqual([heron]);
      expect(waiting()).toEqual(["a"]);
      outbox.sendHeld(heron); // a second press changes nothing
      expect(sent()).toHaveLength(1);

      outbox.setPeers([otter, heron, fox]); // appears later and can have it too
      outbox.sendHeld(otter);
      expect(outbox.choosing).toBe(true);
      outbox.sendHeld(fox);
      expect(sent()).toEqual(["a to Swift Heron", "a to Quiet Otter", "a to Merry Fox"]);
      expect(deliver.mock.calls[0]![1]).toBe(deliver.mock.calls[1]![1]); // read once
      expect(outbox.choosing).toBe(false);
      expect(outbox.goingTo).toEqual([]);
    });

    test("closes when the ones without it leave, but not when this page goes offline", () => {
      outbox.setPeers([]);
      expect(outbox.choosing).toBe(true);
      outbox.setPeers([heron]);
      expect(outbox.choosing).toBe(false);
    });

    test("done lets go of it without touching what was sent", () => {
      outbox.clear();
      expect(outbox.choosing).toBe(false);
      expect(release).not.toHaveBeenCalled();
    });

    test("a new drop starts afresh instead of joining it", async () => {
      await outbox.add(null, async () => selection("b"));
      expect(waiting()).toEqual(["b"]);
      expect(outbox.goingTo).toEqual([]);
    });
  });
});
