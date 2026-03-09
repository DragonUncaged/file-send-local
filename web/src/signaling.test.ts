import { expect, test } from "vitest";
import { Allowance } from "./signaling";

test("never sends more than the server allows, however much there is to say", () => {
  const allowance = new Allowance();
  const sent: number[] = [];
  for (let now = 0; sent.length < 400; ) {
    const wait = allowance.take(now);
    if (wait === 0) sent.push(now);
    now += wait;
  }
  // The server's own count: 120 at once, refilled by 30 a second.
  let tokens = 120;
  let last = 0;
  for (const at of sent) {
    tokens = Math.min(120, tokens + ((at - last) * 30) / 1000) - 1;
    last = at;
    expect(tokens).toBeGreaterThanOrEqual(0);
  }
  expect(sent[99]).toBe(0); // and an ordinary handshake does not wait
});
