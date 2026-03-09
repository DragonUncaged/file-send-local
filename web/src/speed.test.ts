import { expect, test } from "vitest";
import { Speed, timeLeft } from "./speed";

test("speed needs a second of samples, then follows the last few", () => {
  const speed = new Speed();
  expect(speed.current).toBeUndefined();
  speed.add(0, 0);
  speed.add(500, 500);
  expect(speed.current).toBeUndefined();
  speed.add(1000, 1000);
  expect(speed.current).toBe(1000);
  for (let at = 1500; at <= 7000; at += 500) speed.add(at, 1000);
  expect(speed.current).toBe(0);
});

test.each([
  [10, 100, "1 s left"],
  [4500, 100, "45 s left"],
  [12_000, 100, "2 min left"],
  [540_000, 100, "1 h 30 min left"],
])("timeLeft(%i, %i)", (bytes, speed, want) => {
  expect(timeLeft(bytes, speed)).toBe(want);
});
