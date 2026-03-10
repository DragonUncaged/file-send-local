# file-send-local

Send files and whole folders between devices on the same network, from the browser. You run one small server, open its
page on two devices, pick something on one and accept it on the other.

- The devices need only a browser.
- Folders arrive with their subfolders and file names intact.
- Files go directly from browser to browser. The server never sees or stores them.
- Nothing is received until you accept it.

![The page on Anna's laptop, listing Ben's phone and the Living room PC, each with a Send files and a Send folder button](docs/screenshots/devices.png)

## Install and run

You need Git, Make, Go 1.26, Node 22 (22.13 or newer) and pnpm 11 (`npm install -g pnpm@11`). The Makefile uses Unix
commands, so on Windows use WSL or Docker.

```bash
git clone https://github.com/DragonUncaged/file-send-local.git
cd file-send-local
make build
./bin/file-send-local
```

Open http://localhost:8080. To use Docker instead of Make, Go, Node and pnpm, run this in the cloned folder:

```bash
docker build -t file-send-local .
docker run --rm -p 8080:8080 file-send-local
```

**Open it on a second device.** Find the IPv4 address of the computer running the server (in the Wi-Fi settings, or
`hostname -I` on Linux). On a phone or laptop on the same Wi-Fi, open `http://<that address>:8080`. If the page does
not load, allow the port in the computer's firewall.

## Use it

1. Open the page on both devices. Each one appears in the other's list. You can change the name under **This device**.
   The button at the top right switches between light and dark mode.

2. To send, click **Send files** or **Send folder** next to the other device, or drop files and folders anywhere on the
   page. If the page lists several devices, drop onto the one you want, or drop anywhere and then click **Send here**
   next to it. To give several devices the same thing, click **Send here** next to each of them.

   ![A folder is being dragged over Ben's phone in the list. Its row is highlighted and a label says "Drop to send to Ben's phone"](docs/screenshots/drop-folder.png)

   You can add more at any time. What goes to one device is sent one after the other, and you can remove whatever still
   waits. Different devices do not wait for each other.

   ![Anna's laptop in dark mode, sending three folders to Ben's phone. Birthday videos shows its progress, speed and time left. Holiday photos is next in line and Garden plans is 2nd in line, each with a Remove button](docs/screenshots/queue.png)

3. To receive, check the sender, name, file count and size. Then choose **Save to folder…** (where the browser has
   it), **Download** for one file, or **Download as zip**. **Decline** refuses it. When one device offers you several
   things, you can answer all of them at once or decline single ones. If your browser asks whether the page may download
   multiple files, allow it.

   <img src="docs/screenshots/incoming-offer.png" width="390" alt="Ben's phone shows that Anna's laptop wants to send the folder Holiday photos, with buttons to save it to a folder, download it as a zip or decline">

4. Keep both pages open until every transfer says **Sent** or **Saved**. Closing one of them stops what is running and
   what still waits.

   ![Under Transfers, Anna's laptop shows a check mark and says how long sending Holiday photos to Ben's phone took and how fast it was](docs/screenshots/transfer-finished.png)

## Host it yourself

Two devices still have to be on the same network as each other. Your host must provide:

- **HTTPS.** Browsers allow saving into a folder and streaming large downloads to disk only on HTTPS or localhost.
- **WebSockets.** Devices find each other over one at `/api/ws`.
- **Exactly one running instance.** The device list lives in that process's memory, so devices on two instances cannot
  see each other.
- **The visitor's real address.** Devices are grouped by it. If the server sees only your proxy's address, all
  visitors can land in one group and see each other.

### On Render

The included `render.yaml` already has the health check and address settings Render needs, so leave those as they are.

1. Fork this repository.
2. In your fork, set `region` in `render.yaml` to the one nearest you. It cannot be changed after the service is
   created. Check `name` and `plan` too.
3. On Render, choose **New > Blueprint** and pick your fork. Open the service's address when the deploy is done.

### On any server with Docker

1. Build the image as above, then run it so that only the proxy can reach it:

   ```bash
   docker run -d --restart unless-stopped -p 127.0.0.1:8080:8080 \
     -e TRUSTED_PROXIES=172.17.0.1 file-send-local
   ```

   `TRUSTED_PROXIES` is the proxy's address as the container sees it. For a proxy on the same Linux machine that is
   Docker's gateway, usually `172.17.0.1`. `docker network inspect bridge` shows yours.
2. Put an HTTPS reverse proxy in front. It must forward WebSocket upgrades, keep the original `Host` header, and add
   the visitor's address as the last value of `X-Forwarded-For`.
3. If your proxy sends the address in another header, set `CLIENT_IP_HEADER`. If it rewrites `Host`, set
   `ALLOWED_ORIGINS` to your site's address.

### Check that it worked

`/api/healthz` should answer `{"status":"ok"}`. Then open the page and read the **Network** line under the device
name:

- It should show your public IPv4 address, or the start of your IPv6 address ending in `/64`. Two devices on one Wi-Fi
  should show the same value.
- A phone on mobile data should show a different value. `local`, or the same value for everybody, means the proxy
  settings are wrong (`local` is normal only when you connect from the server's own network).

## Good to know

- **Who can see your device.** Anyone who reaches the server from the same public address sees your device name and
  can offer you files. On a VPN, a mobile carrier or shared Wi-Fi that can include strangers.
- **No relay.** If the network blocks devices from reaching each other, as many guest Wi-Fis do, the transfer fails.
- **Plain HTTP has limits.** On `http://<address>:8080` a device can receive at most 200 MB per transfer and cannot
  save into a folder. **Send folder** skips empty folders. The page on `localhost` has none of these limits.
- **IPv4 and IPv6.** On a hosted site, two devices on one Wi-Fi miss each other when one connects over IPv4 and the
  other over IPv6. Compare their Network lines, and use the same version on both.

| Browser | Send a folder | Save into a folder (HTTPS or localhost) |
| --- | --- | --- |
| Chrome, Edge on desktop | yes | yes |
| Chrome on Android | version 132 or newer | version 132 or newer |
| Firefox, Safari on desktop | yes, without empty folders | no, zip only |
| Firefox on Android | version 142 or newer, without empty folders | no, zip only |
| Safari on iPhone and iPad | version 18.4 or newer, without empty folders | no, zip only |

Transfers have been tested in Chrome on macOS. The rest of the table follows MDN's compatibility data.

## Settings (optional environment variables)

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on. |
| `LISTEN_NETWORK` | `tcp` | `tcp4` for IPv4 only, `tcp6` for IPv6 only. |
| `TRUSTED_PROXIES` | none | Comma-separated addresses or CIDR ranges of proxies whose address header is believed. List only your own proxies, or visitors can fake an address. |
| `CLIENT_IP_HEADER` | `X-Forwarded-For` | Header with the visitor's address. `X-Forwarded-For` uses its last value. Any other header must hold exactly one address. |
| `ALLOWED_ORIGINS` | none | Comma-separated extra origins that may open the WebSocket, such as `https://send.example.com`. |
| `ICE_SERVERS` | `stun:stun.l.google.com:19302` | Comma-separated STUN servers that browsers ask for their own address. Set it to empty to use none. |

## How it works

```
  device A (browser)                              device B (browser)
        │        WebSocket                WebSocket      │
        └──────────────►  Go server  ◄───────────────────┘
        ◄═══════════ WebRTC data channel, device to device ═══════════►
```

To build something similar, follow one transfer through the code:

1. **Join a room.** The page opens a WebSocket (`apps/web/src/signaling.ts`, `apps/server/internal/httpapi/ws.go`). The
   server finds the visitor's address (`apps/server/internal/httpapi/clientip.go`) and turns it into a room: one per
   public IPv4 address or IPv6 /64, and `local` for private addresses (`apps/server/internal/hub`).
2. **See devices.** The hub sends the newcomer the list of devices and tells the others when one joins, leaves or is
   renamed (`apps/server/internal/hub/hub.go`).
3. **Connect.** When you pick files (`apps/web/src/source.ts`), the sender creates a WebRTC offer. The server passes the
   offer, answer and network candidates between the two devices, only within a room (`apps/web/src/transfer.ts`).
4. **Offer and accept.** Over the new direct channel, the sender describes the files. No content is sent until the
   receiver accepts (`apps/web/src/transfer.ts`) and it is the transfer's turn. The sender keeps one line per device
   (`apps/web/src/queue.ts`).
5. **Send in chunks.** Files go in chunks of up to 64 KiB. The receiver confirms what it has saved, which is also what
   the progress shows, and the sender stays at most 16 MiB ahead. A slow disk therefore slows the sender instead of
   filling memory (`apps/web/src/transfer.ts`).
6. **Save to disk.** Chunks are written into the chosen folder, or streamed as a download through a service worker,
   zipped on the way if needed (`apps/web/src/sink.ts`, `apps/web/public/sw.js`). Incoming paths are cleaned first, so
   they cannot leave that folder (`apps/web/src/paths.ts`).

The server only needs to know who is connected right now, so there is no database. File bytes never reach it, so there
is no file storage. The web page is embedded in the Go binary (`apps/server/internal/webui`), which leaves one file to
run.

## Work on the code

After `make build`, run `make dev-api` and `make dev-web` in two terminals, then open http://localhost:5173. Before you
send a change, run `make test` (Go and web tests) and `make lint`. The entry points are `apps/server/cmd/server/main.go`
and `apps/web/src/main.ts`.

```
apps/server/   the Go server
apps/web/      the web page
docs/          the screenshots in this README
```

Each folder in `apps/` is a complete app with its own dependencies. A further one, such as a mobile app, gets its own
folder there, for example `apps/mobile`. The files that build and host everything stay at the top.

## Credit and license

The approach follows the LocalSend web app and its signaling server. This is a separate implementation that shares no
code with LocalSend, does not speak its protocol and is not affiliated with it.

This project is released under the [MIT License](LICENSE).
