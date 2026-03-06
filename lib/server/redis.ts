// Rooms in Redis, shared by every server process.
//
// A room is one hash, room:<network>, with a field per device, and one
// pub/sub channel of the same name that carries the room's events. A script
// changes the hash and publishes the event in one step, so the events reach
// every process in the order the changes were made.
//
// It is written to use few commands, because the free Upstash plan counts
// them: nothing is polled and there is no heartbeat. An entry instead carries
// the time its connection ends at the latest (see Member.expires), and the
// room's key expires with its last entry.

import { Redis } from "ioredis";
import type { Member, RoomEvent, Store } from "./store.ts";

// An entry is "<expires> <cid> <json of the peer>", so a script can read the
// first two without parsing JSON.

/**
 * KEYS: room. ARGV: id, entry, now, limit, expires, event.
 * Returns the other live entries, or false when the room is full.
 */
const JOIN = `
local others, stale, last = {}, {}, tonumber(ARGV[5])
local all = redis.call('HGETALL', KEYS[1])
for i = 1, #all, 2 do
  if all[i] ~= ARGV[1] then
    local expires = tonumber(string.match(all[i + 1], '^%d+'))
    if expires > tonumber(ARGV[3]) then
      others[#others + 1] = all[i + 1]
      if expires > last then last = expires end
    else
      stale[#stale + 1] = all[i]
    end
  end
end
if #stale > 0 then redis.call('HDEL', KEYS[1], unpack(stale)) end
if #others >= tonumber(ARGV[4]) then return false end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
redis.call('PEXPIREAT', KEYS[1], last)
redis.call('PUBLISH', KEYS[1], ARGV[6])
return others
`;

/**
 * KEYS: room. ARGV: id, cid, new entry or "" to remove it, event.
 * Does nothing unless the entry still belongs to that connection.
 */
const REPLACE = `
local entry = redis.call('HGET', KEYS[1], ARGV[1])
if not entry or string.match(entry, '^%d+ (%x+) ') ~= ARGV[2] then return 0 end
if ARGV[3] == '' then
  redis.call('HDEL', KEYS[1], ARGV[1])
else
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
end
redis.call('PUBLISH', KEYS[1], ARGV[4])
return 1
`;

type Scripted = Redis & {
  roomJoin(room: string, id: string, entry: string, now: number, limit: number, expires: number, event: string): Promise<string[] | null>;
  roomReplace(room: string, id: string, cid: string, entry: string, event: string): Promise<number>;
};

export class RedisStore implements Store {
  private commands: Scripted;
  private subscriber: Redis;
  private listeners = new Map<string, Set<(event: RoomEvent) => void>>();
  /** The channels Redis has confirmed: the ones a broken subscription loses events of. */
  private subscribed = new Set<string>();
  private resetAt = 0;

  /**
   * onGap is called when the subscription was interrupted: events may have
   * been missed, so what this process told its devices may be out of date.
   */
  constructor(url: string, onGap: () => void) {
    // The client's name is not announced: it would cost a command per connection.
    const options = { disableClientInfo: true };
    this.commands = new Redis(url, options) as Scripted;
    this.commands.defineCommand("roomJoin", { numberOfKeys: 1, lua: JOIN });
    this.commands.defineCommand("roomReplace", { numberOfKeys: 1, lua: REPLACE });
    // A connection that subscribes can do nothing else, hence the second one.
    this.subscriber = new Redis(url, options);

    // Without a listener a connection error would end the process; the
    // client retries by itself and failed commands reject where they are awaited.
    this.commands.on("error", () => {});
    this.subscriber.on("error", () => {});
    let missed = false;
    this.subscriber.on("close", () => (missed ||= this.subscribed.size > 0));
    this.subscriber.on("ready", () => {
      if (missed) onGap();
      missed = false;
    });
    this.subscriber.on("message", (channel: string, payload: string) => {
      const event = JSON.parse(payload) as RoomEvent;
      for (const listener of [...(this.listeners.get(channel) ?? [])]) listener(event);
    });
  }

  async subscribe(room: string, listener: (event: RoomEvent) => void): Promise<() => void> {
    const key = `room:${room}`;
    const listeners = this.listeners.get(key) ?? new Set();
    this.listeners.set(key, listeners);
    listeners.add(listener);
    if (listeners.size === 1) {
      await this.subscriber.subscribe(key);
      this.subscribed.add(key);
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0 || this.listeners.get(key) !== listeners) return;
      this.listeners.delete(key);
      this.subscribed.delete(key);
      this.subscriber.unsubscribe(key).catch(() => {});
    };
  }

  async join(room: string, member: Member, limit: number): Promise<Member[] | undefined> {
    const event: RoomEvent = { t: "put", member };
    const others = await this.commands.roomJoin(
      `room:${room}`, member.id, encode(member), Date.now(), limit, member.expires, JSON.stringify(event),
    );
    return others?.map(decode);
  }

  async update(room: string, member: Member): Promise<void> {
    const event: RoomEvent = { t: "put", member };
    await this.commands.roomReplace(`room:${room}`, member.id, member.cid, encode(member), JSON.stringify(event));
  }

  async leave(room: string, id: string, cid: string): Promise<void> {
    const event: RoomEvent = { t: "del", id, cid };
    await this.commands.roomReplace(`room:${room}`, id, cid, "", JSON.stringify(event));
  }

  async signal(room: string, from: string, to: string, data: unknown): Promise<void> {
    const event: RoomEvent = { t: "signal", from, to, data };
    await this.commands.publish(`room:${room}`, JSON.stringify(event));
  }

  async close(): Promise<void> {
    this.commands.disconnect();
    this.subscriber.disconnect();
  }

  reset(): void {
    if (Date.now() - this.resetAt < 5000) return; // several joins give up at about the same time
    this.resetAt = Date.now();
    this.commands.disconnect(true);
    this.subscriber.disconnect(true);
  }
}

function encode({ cid, expires, ...peer }: Member): string {
  return `${expires} ${cid} ${JSON.stringify(peer)}`;
}

function decode(entry: string): Member {
  const [expires = "", cid = ""] = entry.split(" ", 2);
  return { ...JSON.parse(entry.slice(expires.length + cid.length + 2)), cid, expires: Number(expires) };
}
