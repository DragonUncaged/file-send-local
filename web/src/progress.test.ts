import { describe, expect, test } from "vitest";
import { formatDuration, formatFinished, formatPlace, formatProgress, fraction, Total } from "./progress";
import type { Status } from "./transfer";

const MB = 1024 * 1024;
/** The spaces inside a part do not break. */
const plain = (text: string) => text.replaceAll("\u00a0", " ");

test("describes how far a transfer is", () => {
  expect(plain(formatProgress({ files: 3400, filesDone: 120, size: 600 * MB, bytes: 2 * MB }))).toBe("0% · 2.0 MB of 600 MB · 120 of 3,400 files");
  expect(formatProgress({ files: 1, filesDone: 0, size: 600 * MB, bytes: 599.9 * MB }, ["9 MB/s"])).toBe("99% · 600\u00a0MB\u00a0of\u00a0600\u00a0MB · 9\u00a0MB/s");
});

test("empty files make progress too", () => {
  expect(fraction({ files: 4, filesDone: 1, size: 0, bytes: 0 })).toBe(0.25);
  expect(fraction({ files: 0, filesDone: 0, size: 0, bytes: 0 })).toBe(0);
});

test.each([
  [400, "under a second"],
  [12_300, "12 s"],
  [59_800, "1 min"],
  [125_000, "2 min 5 s"],
  [3_780_000, "1 h 3 min"],
])("%d ms is %s", (ms, text) => expect(formatDuration(ms)).toBe(text));

test("the average speed leaves out what has no size", () => {
  expect(plain(formatFinished("Sent", 600 * MB, 12_000))).toBe("Sent in 12 s · 50.0 MB/s on average");
  expect(plain(formatFinished("Saved", 0, 12_000))).toBe("Saved in 12 s");
});

test.each([[0, "next in line"], [1, "2nd in line"], [2, "3rd in line"], [3, "4th in line"], [10, "11th in line"], [20, "21st in line"]])(
  "%d ahead is %s",
  (ahead, text) => expect(formatPlace(ahead)).toBe(text),
);

describe("Total", () => {
  function item(peer: string, status: Status, size: number, bytes = 0) {
    return { peer: { id: peer }, status, size, bytes, get finished() { return ["done", "failed", "declined"].includes(this.status); } };
  }

  test("is there for two unfinished items or more, and keeps counting the finished ones", () => {
    const total = new Total();
    const a = item("1", "transferring", 100 * MB, 50 * MB);
    total.add(a);
    expect(plain(total.describe("send"))).toBe("");
    const b = item("1", "waiting", 100 * MB);
    const c = item("1", "queued", 200 * MB);
    total.add(b);
    total.add(c);
    expect(plain(total.describe("send"))).toBe("3 items left to send · 50.0 MB of 400 MB");
    Object.assign(a, { status: "done", bytes: 100 * MB });
    expect(plain(total.describe("send"))).toBe("2 items left to send · 100 MB of 400 MB");
    b.status = "declined"; // it is not going to be sent, so it does not count
    expect(plain(total.describe("send"))).toBe("");
    c.status = "done";
    expect(plain(total.describe("send"))).toBe("");

    total.add(item("1", "queued", MB)); // a new start
    total.add(item("1", "queued", MB));
    expect(plain(total.describe("send"))).toBe("2 items left to send · 0 B of 2.0 MB");
  });

  test("adds up the speeds of devices side by side, and the slowest one sets the time", () => {
    const total = new Total();
    const fast = item("1", "transferring", 100 * MB);
    const slow = item("2", "transferring", 100 * MB);
    total.add(fast);
    total.add(slow);
    for (let second = 0; second <= 2; second++) {
      fast.bytes = second * 20 * MB;
      slow.bytes = second * 5 * MB;
      total.measure(second * 1000);
    }
    expect(plain(total.describe("receive"))).toBe("2 items left to receive · 50.0 MB of 200 MB · 25.0 MB/s · 18 s left");
  });

  test("gives no time while one of the devices has not answered", () => {
    const total = new Total();
    const running = item("1", "transferring", 100 * MB);
    total.add(running);
    total.add(item("2", "waiting", 100 * MB));
    total.measure(0);
    running.bytes = 10 * MB;
    total.measure(1000);
    expect(plain(total.describe("send"))).toBe("2 items left to send · 10.0 MB of 200 MB · 10.0 MB/s");
  });
});
