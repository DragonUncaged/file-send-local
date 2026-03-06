# file-send-local

Send files and whole folders between devices on the same network, from the
browser. Open the page on two devices, pick a folder on one, accept on the
other. The folder arrives with its subfolders and file names as they were.

It is one Next.js app. It serves the page and helps devices find each other.
The files go directly from one browser to the other over WebRTC. They never
pass through the server and the server stores no files.

It runs on Vercel with a small Redis beside it, and on any machine with Node.

## How it works

```
  device A (browser)                              device B (browser)
        │                                                │
        │  WebSocket /api/ws        WebSocket /api/ws    │
        ▼                                                ▼
   server process ◄────────────  Redis  ────────────► server process
   (may be the same one)   who is on which network,
                           relay of the WebRTC handshake

        ◄═══════════ WebRTC data channel, device to device ═══════════►
                     offer, accept, then the files in chunks
```

- **Discovery.** The server groups devices by the address they connect from.
  Devices behind one public IPv4 address, or in one IPv6 /64, share a room
  and see each other. Devices that reach the server from a private or
  loopback address are on the server's own network and share the `local`
  room, which is what you get when you run it on a laptop at home.
- **Handshake.** The sender's browser opens a WebRTC connection to the
  receiver's. The server relays the offer, the answer and the ICE candidates
  between two devices in the same room, and nothing else.
- **Transfer.** The sender describes what it wants to send. The receiver sees
  who is sending, the name, the file count and the total size, and accepts or
  declines. Files then travel in chunks of at most 64 KiB.
- **Memory.** The sender reads 1 MiB of a file at a time and stops when the
  channel buffer is full or when it is more than 16 MiB ahead of what the
  receiver has written to disk. The receiver asks for the next chunk only
  after it wrote the last one.

### Rooms

A hosted site runs as several server processes, and two devices of one
network can land on different ones. So the rooms are not kept in a process.
A room is one Redis hash, `room:<network>`, with an entry per device, and a
pub/sub channel of the same name. Joining, renaming and leaving change the
hash and publish the change in one script, so every process hears the same
events in the same order. Handshake messages travel over the same channel.

Without Redis the rooms live in the memory of the one process. That is how
`pnpm dev`, `pnpm start` and most tests run.

The server's rules are the same in both cases: 32 devices to a room, messages
of at most 64 KiB, 30 messages a second per device with a burst of 120, and a
device that floods, sends something oversized, or stops reading is
disconnected. Connections from pages on other sites are refused.

### Connections that end

Vercel ends a function after five minutes, and a WebSocket with it. The page
handles that so it is not noticed:

- Each page makes up a random key when it loads and shows it on every
  connection. The server derives the device's id from it, so a reconnect is
  the same device to everybody else. Other devices only ever see the id, and
  the id does not let anyone claim to be that device.
- Thirty seconds before the end, the server tells the page. The page opens
  the next connection while the current one still works, and the server
  switches over at one point in the room's events, so nothing is delivered
  twice. The old connection stays open for five more seconds and still
  passes on what was already on its way in either direction, so nothing is
  lost. The other devices are told nothing.
- If a connection is cut without warning, the page reconnects at once, keeps
  showing the list it had, and holds handshake messages until it is back. It
  says "Connecting…" only when the connection has stayed away for four
  seconds.
- A transfer does not use the WebSocket once the two browsers are connected.
  A cut does not touch it, and an offer waiting for an answer stays where it
  is.

A device's entry in Redis carries the time its connection will have ended.
There is no heartbeat. If a server process dies and takes its devices'
connections along, the pages reconnect elsewhere and take their entries over.
A device whose page is gone too never comes back. It disappears from the
others' lists when its entry runs out. That takes at most the connection
limit plus 15 seconds of grace plus a 5 second check, which is 5 minutes 20
seconds on Vercel. A device that closes its page is removed right away, and
one that stops answering the server's pings within 50 seconds.

One gap remains. Handshake messages in flight are not kept anywhere. If a
server process dies in the moment two devices are shaking hands, or Redis is
unreachable just then, a message can be lost. That transfer then fails with
"Could not start a transfer" and has to be sent again. After a Redis outage
the servers reconnect within about two seconds of Redis being back, and
devices that were connected throughout keep their lists.

## Run locally

You need Node 22.18 or newer, and pnpm. The tests pass on Node 22, 24 and 26.

```bash
pnpm install
pnpm dev                    # http://localhost:3000, reloads as you edit
pnpm build && pnpm start    # the production build
```

Open `http://localhost:3000` in two browser windows to try it on one machine.
For other devices on your Wi-Fi, open `http://<this machine's LAN address>:3000`
on each of them. That works with the limits a plain HTTP page brings: a device
can receive at most 200 MB per transfer there, and Send folder uses the file
list. Serve the app over HTTPS to lift both. See the tables below.

Both commands run `server.ts`, not `next dev` or `next start`. Next.js has no
way to accept a WebSocket. Vercel provides `upgradeWebSocket` in
`@vercel/functions` for that, and it only works on Vercel. `server.ts` is the
thinnest replacement I could make. It starts Next.js as usual and accepts
`/api/ws` itself, with the code in `lib/server` that the Vercel route also
runs. Node runs it directly, without a build step.

Set `REDIS_URL` to use Redis locally, for example to run two processes that
share rooms:

```bash
redis-server --port 6400 &
REDIS_URL=redis://127.0.0.1:6400 PORT=3000 pnpm start &
REDIS_URL=redis://127.0.0.1:6400 PORT=3001 pnpm start &
```

To rehearse Vercel's cut, shorten the limit with `WS_MAX_SECONDS=30`, or send
a running server `kill -USR2 <pid>`: it drops every WebSocket without a close
frame, as a process that died would.

## Hosting on Vercel

What has to exist:

1. A Vercel project made from this repository. Next.js is detected, and no
   build settings or `vercel.json` are needed. Fluid compute must be on, which
   it is by default for new projects.
2. A Redis reachable over TLS. The free Upstash Redis from the Vercel
   Marketplace is enough. Connect it to the project so its variables are set.
3. One variable with the Redis connection string: `REDIS_URL`, or `KV_URL` if
   that is the name the integration uses. It must be the `rediss://` URL, not
   the REST one. The app ignores `KV_REST_API_URL` and `KV_REST_API_TOKEN`,
   because a subscription needs a real connection.

On Vercel the app never falls back to memory. Without the variable the page
says "This site is not set up yet: Redis is not configured on the server."
and `/api/healthz` answers 503.

After deploying, open the page and read the Network line under your device
name. It should show your public IPv4 address or IPv6 network prefix. The
server takes the address from `x-real-ip`, the header Vercel sets for it,
through `ipAddress()` from `@vercel/functions`.

On a hosted site, two devices on the same Wi-Fi can land in different rooms
if one reaches the server over IPv4 and the other over IPv6. They will not
see each other. Connect over the same address family on both devices. For
example, temporarily turn off IPv6 on the device using it and reload the page
on both devices. The Network line should match on both devices.

### What the Hobby plan allows

Figures from Vercel's documentation in December 2026.

- **Five minutes per connection.** A function runs for 300 seconds at most on
  Hobby, and the route asks for exactly that. The page renews its connection
  a little after four minutes, as described above.
- **Connected time is the limit that matters.** An open WebSocket keeps its
  function instance running. Vercel counts the instance's 2 GB of memory
  until the last connection on it closes, however many share it. Hobby
  includes 360 GB-hours a month. That is 180 hours a month, 6 hours a day, in
  which at least one device is connected, if all devices are on one instance.
  The allowance covers every project of the account. Vercel's pages say a
  Hobby team that goes over is paused, in most cases for 30 days, and that
  its deployments then answer `503 DEPLOYMENT_PAUSED`.
- **Invocations and CPU** are far from their limits. A connected device is
  one invocation every five minutes or so, about 13 an hour, against a million
  a month. CPU time is only counted while a message is handled.

### Connection time

Because of that limit, a page on Vercel does not hold a connection it is not
using. The server tells the page the two periods, and the page does the rest.

- **Out of view for 30 seconds:** a page in a background tab, in a minimised
  window or on a locked phone disconnects. It reconnects the moment it is
  looked at again, and nothing is shown.
- **In view but unused for 5 minutes:** the page disconnects and says
  "Paused, because nobody was using this page. Move the pointer, tap or press
  a key to reconnect." It keeps showing the devices it knew, dimmed. Moving
  the pointer over the page, a tap, a key or bringing the tab back reconnects
  it, usually within a second. A click on a Send button is such a touch, and
  what it sends waits for the connection.
- **Never while it is needed:** a page stays connected while a transfer is
  being set up and while a send waits for an answer, on either device. A
  transfer that is under way does not need the server, so the page may
  disconnect in the middle of one and the files keep flowing.

A resting page is the same device when it returns. To the others it leaves
the list and joins again. They cannot send to it while it rests, so wake the
receiving device first.

`HIDDEN_DISCONNECT_SECONDS` and `IDLE_DISCONNECT_SECONDS` change the two
periods, and `0` turns either off. Off Vercel both are off by default,
because a connection to a server of your own costs nothing.

What that comes to, counting the time in which at least one page is connected:

| A day of use | Connected | Of the 180 hours |
| --- | --- | --- |
| 5 sends of about 3 minutes, tabs closed or put in the background after | 18 min a day, 9 hours a month | 5% |
| The same, with one page left open in view each time | 40 min a day, 20 hours a month | 11% |
| 20 sends a day, one page left in view each time | 2 h 40 min a day, 80 hours a month | 44% |

Two things can still use the allowance up. A page that someone keeps using
all day stays connected all day, and more than 6 hours a day of that is over
the limit. And an offer that nobody answers keeps both pages connected until
it is answered, cancelled or one page is closed. I kept that rule as it was
asked for. A time limit on unanswered offers would close the hole.

### Redis usage

The free Upstash plan allows 500,000 commands a month. Upstash counts a
script as one command plus one for each command the script runs.

Nothing is sent to Redis while devices sit idle, apart from the renewals:
there is no heartbeat and nothing is polled. Counted on a local Redis, a
renewal is one script running four commands, so five as Upstash counts.

| What | Commands |
| --- | --- |
| A device staying connected for an hour on Vercel, renewing every 4 min 20 s | about 70 |
| A device arriving and later leaving, or resting and returning | about 11 |
| The handshake of one transfer, one command per relayed message | 10 to 20 |
| A rename | 4 |

One send between two devices, with both pages opened for it and one of them
pausing and returning once, is about 85 commands. Five of those a day come to
about 13,000 commands a month, under 3% of the plan. Using up all 180
connected hours that Vercel allows, with five devices each time, is about
63,000. Vercel's limit is reached long before this one.

The Upstash documentation I read does not say whether delivering a published
message to a subscriber is counted. If it is, the figures above roughly
double and are still far inside the plan.

## Folder sharing per browser

Support is taken from MDN's browser compatibility data as of December 2026.
I ran the transfers themselves in Chrome 159 on macOS only. The other rows
say what each browser's APIs allow, and I have not run them there.

Sending a folder ([directory picker compatibility](https://developer.mozilla.org/en-US/docs/Web/API/Window/showDirectoryPicker), [folder input compatibility](https://developer.mozilla.org/en-US/docs/Web/API/HTMLInputElement/webkitdirectory)):

| Browser | Pick a folder | Drop a folder |
| --- | --- | --- |
| Chrome, Edge on desktop | includes empty folders on HTTPS or localhost | yes |
| Firefox on desktop | files only | yes |
| Safari on macOS | files only | yes |
| Chrome on Android | from version 132, includes empty folders on HTTPS or localhost where the directory picker is available | no drag and drop on phones |
| Firefox on Android | files only from version 142 | no |
| Safari on iPhone and iPad | files only from iOS 18.4 | no |

**Send folder** uses directory traversal when available. **Send folder from
file list (skips empty folders)** uses the browser's folder input. You can
choose it if the first picker refuses a folder, or when traversal is
unavailable, including on plain HTTP LAN pages.

Older mobile versions may still show the Send folder button, because the browser
reports the feature while ignoring it. There the picker offers files only, and
whatever you pick is sent as loose files.

Receiving a folder:

| How it is saved | Where | Needs |
| --- | --- | --- |
| Written into a folder you choose, same structure | Chrome and Edge on desktop, Chrome on Android from 132 | HTTPS or localhost |
| One zip download, streamed to disk | Chrome, Edge, Firefox, Safari | HTTPS or localhost |
| One zip download, held in memory first, at most 200 MB per transfer | every browser | a plain HTTP page |

The receiver can use **Save to folder** where the browser supports writing to
a chosen directory, or **Download as zip** everywhere. A single loose file
downloads as itself.

On HTTPS and localhost, downloads stream to disk through `public/sw.js`
and nothing is held in memory, whatever the size. If an older service worker
is still active after an update, close other tabs for this site and reload.

A page opened over plain HTTP on a LAN address has no service worker and no
folder picker, because browsers offer both only on HTTPS and localhost. There
the page holds the download in memory and then saves it, up to 200 MB per
transfer. It refuses a larger transfer and says to open the app over HTTPS or
localhost. Chrome also parks a download from a plain HTTP page until you press
Keep.

Things worth knowing:

- Dragging and dropping a folder preserves empty subfolders where folder drop is supported.
- Save to folder never overwrites. If the folder you choose already has
  `photos`, the new one becomes `photos (2)`.
- Known limitation: that check is safe between tabs of one site. If you open
  the app under two different addresses and both save a folder with the same
  name into the same local folder at the same moment, they can end up sharing
  one name.
- A cancelled or failed transfer leaves no half-written file. Files that had
  already finished stay where they are.
- Zip archives are stored without compression and use Zip64 when they pass
  4 GiB.
- File and folder names from the other device are cleaned before use, so a
  path like `../../x` cannot leave the folder you chose.

## Who can see my device

Anyone who reaches the server from the same public address. At home that is
your household. On a mobile carrier, a VPN, or shared Wi-Fi it can include
strangers, since many people leave through one address. They see your device
name and can offer you files. Nothing is received until you accept, so decline
what you did not expect.

The page shows the network it was placed in under the device name. The server
also refuses WebSocket connections that come from pages on other sites.

Both devices must be able to reach each other directly. There is no relay, so
a guest Wi-Fi that isolates clients from each other makes transfers fail with
a "Could not start a transfer" message.

## Configuration

Everything is optional, except Redis on Vercel.

| Variable | Default | Meaning |
| --- | --- | --- |
| `REDIS_URL`, or `KV_URL` | none | Redis connection string (`redis://` or `rediss://`). Required on Vercel. Elsewhere, rooms live in memory without it. |
| `HIDDEN_DISCONNECT_SECONDS` | `30` on Vercel, `0` elsewhere | How long a page that is out of view stays connected. `0` means for as long as it is open. |
| `IDLE_DISCONNECT_SECONDS` | `300` on Vercel, `0` elsewhere | How long a page that is in view but not used stays connected before it pauses. `0` means it never pauses. |
| `ICE_SERVERS` | `stun:stun.l.google.com:19302` | Comma-separated STUN URLs handed to browsers. Empty means none, which is fine when all devices share one LAN. |
| `ALLOWED_ORIGINS` | none | Comma-separated public WebSocket origins, such as `https://send.example.com`, for proxies that rewrite the request Host. Origins matching the request Host are allowed by default. |

These apply to `server.ts` only, so not on Vercel:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on. |
| `WS_MAX_SECONDS` | `300` | How long a connection lives before the page must renew it. The default is Vercel's limit, so a local run behaves like the hosted one. |
| `TRUSTED_PROXIES` | none | Comma-separated addresses or CIDR ranges of reverse proxies authorized to supply client addresses. |
| `CLIENT_IP_HEADER` | `X-Forwarded-For` | Header a trusted proxy puts the client address in. `X-Forwarded-For` uses its rightmost value. Any other name is read as one address. |

Rooms depend on the client address, and a forwarded header is something any
client can send. So `server.ts` reads it only when the connection itself comes
from a trusted proxy. A wrong setting has one of two effects. If the server
cannot see real addresses, everybody lands in one room. If it believes a
header it should not, a visitor can claim someone else's address and join
their room.

### On your own server

Vercel is the only host this was set up and tried for. The app should run
anywhere Node does: `pnpm build`, then `pnpm start` behind a proxy that
terminates HTTPS. Set `TRUSTED_PROXIES` to the addresses the app sees for the
proxy, such as `127.0.0.1,::1` for a proxy connecting over loopback. Have the
proxy append the verified client address as the rightmost `X-Forwarded-For`
value, pass WebSocket upgrades through, and preserve the browser's Host
header, or set `ALLOWED_ORIGINS` to the public origins. One process needs no
Redis. More than one need `REDIS_URL`.

## Tests

```bash
pnpm lint         # eslint
pnpm typecheck    # tsc
pnpm test         # vitest
pnpm build        # the production build
```

`pnpm test` starts real servers on real sockets and talks to them over
WebSockets:

- The server's behaviour, once with rooms in memory and once in Redis:
  discovery, the handshake relay, renaming, leaving, isolation between
  networks, the room limit, and the misbehaving devices. Those send an
  oversized message, a flood or garbage, or stop reading or answering pings.
- Connections that end: the same key is the same device, a reconnect is not
  seen by the others, the renewal notice and the cut at the limit, a device
  whose server died expiring, a Redis that stops answering.
- Two servers sharing one Redis, with a device on each.
- The page's connection code against a real server: renewal without a gap,
  a cut that the user does not see, handshake messages held while away, and
  the rests: out of view, in view but unused, held while a send waits, and
  back at a touch.
- The rules in isolation: rooms by address, name cleaning, client addresses
  behind proxies, the origin check.
- The built app started as `node server.ts`: the page, the service worker,
  health, and WebSockets through it. This one needs `pnpm build` first and is
  skipped without a build.
- The transfer protocol, path cleaning and saving, as before.

The Redis tests use the Redis at `TEST_REDIS_URL`. Without that variable they
start a throwaway `redis-server` if one is installed, and are skipped with a
warning if not. CI in `.github/workflows/ci.yml` runs all four commands on
every pull request and on `main`, with Redis as a service container.

### What was tried by hand, and what was not

Tried, on one Mac, with two server processes on different ports sharing one
local Redis and one headless Chrome 159 on each, the connection limit set to
30 seconds:

- The two devices find each other across the two processes.
- A folder of 310 files in 32 folders with one 150 MB file arrives identical
  by path and SHA-256, as a streamed zip and with Save to folder. The same
  folder saved twice lands as `name` and `name (2)`.
- A single file downloads as itself. A folder picked with the Send folder
  button arrived identical in one full run. In the next run that step started
  no transfer, once. Fifteen further attempts all worked, and I have not
  found the cause.
- Decline, cancel from either side in the middle of 3 GB, and the sender's
  page going away behave as before and leave no partial download.
- A 3 GB transfer keeps going while both servers drop every WebSocket three
  times, and arrives identical. An offer left unanswered for 70 seconds
  through two such cuts and several renewals is still there, and is then
  accepted and arrives identical. Through all of it the device list never
  emptied and "Connecting…" never showed.
- A device whose server was killed disappears from the other's list within
  the documented bound, and returns by itself when a server is back.
- Redis going away for eight seconds and coming back. The lists stayed up
  and a transfer sent a few seconds later arrived. One sent in the first
  second or two after Redis returned did not start, which is the gap
  described above.
- A server started as on Vercel without Redis says so.

Not tried:

- The app on Vercel with Redis. Everything above ran on `server.ts`. The
  Vercel route in `app/api/ws/route.ts` shares its code but is a different
  entry point. On Vercel only the state without Redis was seen: the page says
  the site is not set up, the health check answers 503, and a WebSocket is
  accepted and closed with that reason. Rooms, Vercel's real cut at five
  minutes, its proxy's handling of pings, and Upstash over TLS have not been
  exercised.
- Any browser but Chrome on macOS: no Firefox, Safari, Android or iOS. The
  per-browser tables come from MDN's compatibility data.
- Two devices on two machines. Both browsers were on one Mac, so the WebRTC
  connection never crossed a real network or a NAT.
- A real folder on disk picked through the native dialog, which automation
  cannot drive. The picker was replaced with one returning the browser's
  private file system, a real directory handle, so the app's own reading and
  writing code ran.
- Drag and drop, and the 200 MB in-memory path of plain HTTP pages. That code
  is unchanged from the version before, where the HTTP path was tried.
- The rests of a page that is out of view or unused, in a real browser. They
  are covered by automated tests with a simulated page only.

## Not built yet

- A pairing code, so two devices that reach a hosted site over IPv4 and IPv6
  can still find each other.
- Renaming files whose names Windows reserves, such as `CON` and `NUL`.
- A lower or adjustable cap on unanswered incoming offers.
- A time limit on an offer nobody answers. On Vercel such an offer keeps both
  pages connected.
- Talking to the official LocalSend apps or their protocol.
- A relay for devices on different networks, or any server-side storage.
- Accounts or login.
- Native or desktop apps.
- Sending text or the clipboard.
- Translations.
- Resuming a transfer that was interrupted.

## Repo layout

```
app/page.tsx           the one screen
app/transfer-row.tsx   one transfer in the list
app/api/ws/route.ts    the WebSocket endpoint on Vercel
app/api/healthz/       health, and where the rooms are kept
server.ts              the server everywhere else
lib/protocol.ts        the messages between page and server
lib/server/            rooms, limits and rules, the Redis and memory stores
lib/client/            signaling, transfer protocol, picking, saving
public/sw.js           service worker that streams downloads to disk
test/                  test servers and devices, Redis for the tests
.github/workflows/     CI
```

The page is one React client component with one hand-written stylesheet and
no UI library. `client-zip` builds the zip downloads.

## Credit

The approach follows the LocalSend web app and its signaling server: rooms by
network address, a WebSocket for the handshake, a WebRTC data channel for the
data. This is a separate implementation that shares no code with LocalSend,
does not speak its protocol and is not affiliated with it.
