# file-send-local

Send files and whole folders between devices on the same network, from the
browser. Open the page on two devices, pick a folder on one, accept on the
other. The folder arrives with its subfolders and file names as they were.

One small Go binary serves the web UI and helps devices find each other.
The files go directly from one browser to the other over WebRTC. They never
pass through the server and the server stores nothing.

## How it works

```
  device A (browser)                              device B (browser)
        │                                                │
        │  WebSocket /api/ws        WebSocket /api/ws    │
        └──────────────►  Go server  ◄───────────────────┘
                          chi router
                          ├── embedded web UI
                          └── rooms in memory: who is on which network,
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
  after it wrote the last one. During a 4.4 GiB transfer between two Chrome
  instances, the busiest process of the receiving browser stayed between 280
  and 320 MB and the sender's under 190 MB.

## Run locally

You need Go 1.26, Node 22 and pnpm.

```bash
make build                 # builds the web UI, embeds it, compiles the binary
./bin/file-send-local      # http://localhost:8080
```

Open `http://localhost:8080` in two browser windows to try it on one machine.
For other devices on your Wi-Fi, open `http://<this machine's LAN address>:8080`
on each of them. That works with the limits a plain HTTP page brings: a device
can receive at most 200 MB per transfer there, and Send folder leaves out empty
folders. Serve the app over HTTPS to lift both. See the tables below.

For frontend work, run `make dev-api` and `make dev-web`. Vite serves the UI
on port 5173 and proxies `/api`, including the WebSocket, to the Go server.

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

**Send folder** uses the directory picker where the browser has one. Elsewhere,
including on plain HTTP LAN pages, it uses the browser’s folder input, and empty
folders are not sent. Chrome refuses to pick a few protected folders, such as
Downloads. Drag such a folder onto the device instead.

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

On HTTPS and localhost, downloads stream to disk through `web/public/sw.js`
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
a "Could not connect" message.

## Configuration

Everything is optional.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on. |
| `LISTEN_NETWORK` | `tcp` | Listener address family. Use `tcp4` for IPv4 only or `tcp6` for IPv6 only. |
| `TRUSTED_PROXIES` | none | Comma-separated addresses or CIDR ranges of reverse proxies authorized to supply client addresses. |
| `CLIENT_IP_HEADER` | `X-Forwarded-For` | Header a trusted proxy puts the client address in. `X-Forwarded-For` uses its rightmost value. Any other name, such as `Fly-Client-IP`, is read as one address. |
| `ALLOWED_ORIGINS` | none | Comma-separated public WebSocket origins, such as `https://send.example.com`, for proxies that rewrite the request Host. Origins matching the request Host are allowed by default. |
| `ICE_SERVERS` | `stun:stun.l.google.com:19302` | Comma-separated STUN URLs handed to browsers. Empty means none, which is fine when all devices share one LAN. |

Rooms depend on the client address, and a forwarded header is something any
client can send. So the server reads it only when the connection itself comes
from a trusted proxy. A wrong setting has one of two effects. If the server
cannot see real addresses, everybody lands in one room. If it believes a
header it should not, a visitor can claim someone else's address and join
their room.

## Tests

```bash
make test      # go vet, Go tests with the race detector, web unit tests
make lint      # eslint
```

The Go tests cover the room logic and the HTTP layer with real WebSocket
clients: discovery, the handshake relay, isolation between networks, client
address resolution behind proxies, the origin check and the limits. The web
tests cover path cleaning and transfer protocol behavior. CI in `.github/workflows/ci.yml` runs all of it
plus the web build on every pull request and on `main`.

## Hosting

Serve it over HTTPS. Folder saving and streamed downloads need it.

Run exactly one instance. The rooms live in that instance's memory, so with
two instances, two devices at the same address can land on different ones and
never see each other.

After deploying, open the page and read the Network line under your device
name. It should show your public IPv4 address or IPv6 network prefix. If it
says `local` or shows an unexpected network, check the proxy settings.

On a hosted site, two devices on the same Wi-Fi can land in different rooms
if one reaches the server over IPv4 and the other over IPv6. They will not
see each other. Connect over the same address family on both devices. For
example, use an IPv4-only hostname if your host provides one, or temporarily
turn off IPv6 on the device using it and reload the page on both devices.
The Network line should match on both devices.

- **Fly.io.** The lightest option I found that works. One `shared-cpu-1x`
  machine with 256 MB costs $2.19 a month if it never stops, per Fly's pricing
  page in December 2026, and `fly.toml` lets it stop when nobody is connected.
  Run `fly launch --copy-config --no-deploy`, then `fly deploy --ha=false`.
  The `--ha=false` matters, since Fly starts two machines by default.
  The blueprint uses an IPv4-only listener so requests to the service pass
  through Fly Proxy. [Fly Proxy and private networking](https://community.fly.io/t/security-guidance-verifying-fly-proxy-socket-peers-and-forwarded-headers/28891)
- **Render.** Create a Blueprint from `render.yaml`. The free plan works and
  runs a single instance. It sleeps after 15 minutes without traffic and takes
  about a minute to wake. Render's reference docs do not name the header that
  carries the visitor's address. Their own articles say Cloudflare sets
  `CF-Connecting-IP` on public services, so the blueprint uses that. Check the
  Network line after the first deploy.
- **Your own server.** Run the Docker image, or the binary, behind Caddy or
  nginx. Set `TRUSTED_PROXIES` to the addresses the Go server sees for the
  proxy, such as `127.0.0.1,::1` for a proxy connecting over loopback.
  Configure the proxy to set the client IP header to the verified client
  address or append that address as the rightmost value. Preserve the
  browser’s Host header, or set `ALLOWED_ORIGINS` to the public origins.
  For nginx on the same host:

  ```nginx
  location / {
      proxy_pass http://127.0.0.1:8080;
      proxy_http_version 1.1;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection "upgrade";
      proxy_set_header Host $http_host;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
  ```
- **Vercel.** Not a fit, so there is no Vercel config here. Vercel Functions
  do serve WebSockets now, but its docs say that clients in the same room can
  connect to different function instances, that room membership belongs in an
  external data store, and that a connection closes when the function reaches
  its maximum duration, which is 300 seconds on the Hobby plan. This server
  keeps rooms in memory on purpose and has no database. The WebSocket docs
  also show no Go or container example. Making it work would mean adding
  Redis, which is more moving parts than one small machine on Fly.

To build and run the image yourself:

```bash
docker build -t file-send-local .
docker run --rm -p 8080:8080 file-send-local
```

Nothing in this repository deploys anything. The two config files are for
when you decide to.

## Frontend choice

Snip uses Next.js with shadcn/ui. This app does not. It is Vite with plain
TypeScript and one hand-written stylesheet, with `client-zip` as the only
runtime dependency.

The app is one screen with no routing, forms or data tables, and the work is
in the WebRTC and file code, which a UI framework does not help with. The
whole bundle is 24 kB of JavaScript, 9.5 kB gzipped. Everything around it
follows Snip: the code lives in `web/`, pnpm installs it, `pnpm lint` and
`pnpm build` check it, and `make web` copies the build into
`internal/webui/dist` where the Go binary embeds it.

## Not built yet

- Talking to the official LocalSend apps or their protocol.
- A relay for devices on different networks, or any server-side storage.
- Accounts or login.
- Native or desktop apps.
- Sending text or the clipboard.
- Translations.
- Resuming a transfer that was interrupted.

## Repo layout

```
cmd/server/          entrypoint
internal/config/     environment variables
internal/hub/        rooms, discovery and the handshake relay
internal/httpapi/    router, WebSocket endpoint, client address, static files
internal/webui/      go:embed of the built frontend
web/src/             signaling, transfer protocol, saving, UI
web/public/sw.js     service worker that streams downloads to disk
.github/workflows/   CI
```

## Credit

The approach follows the LocalSend web app and its signaling server: rooms by
network address, a WebSocket for the handshake, a WebRTC data channel for the
data. This is a separate implementation that shares no code with LocalSend,
does not speak its protocol and is not affiliated with it.
