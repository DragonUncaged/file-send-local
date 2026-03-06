"use client";

// The whole app is this one screen: this device's name, the other devices on
// the network, and the transfers with them. Discovery lives in
// lib/client/signaling, the transfer itself in lib/client/transfer.

import { useEffect, useRef, useState, type DragEvent } from "react";
import { Signaling, type Peer } from "@/lib/client/signaling";
import { canSaveToFolder, downloadWorker, pickFolder } from "@/lib/client/sink";
import { canPickFolder, fromDirectory, fromDrop, fromInput, type Selection } from "@/lib/client/source";
import { Transfers, type Transfer } from "@/lib/client/transfer";
import { TransferRow } from "./transfer-row";

function randomName(): string {
  const pick = (words: string[]) => words[Math.floor(Math.random() * words.length)]!;
  const adjectives = ["Quiet", "Bright", "Swift", "Gentle", "Brave", "Calm", "Clever", "Merry", "Tidy", "Lucky"];
  const animals = ["Otter", "Heron", "Fox", "Lynx", "Wren", "Seal", "Hare", "Ibis", "Koala", "Panda"];
  return `${pick(adjectives)} ${pick(animals)}`;
}

function deviceKind(): Peer["kind"] {
  const agent = navigator.userAgent;
  if (/iPad|Tablet/i.test(agent)) return "tablet";
  if (/Mobi|Android|iPhone/i.test(agent)) return "phone";
  return "desktop";
}

// Storage can be unavailable (private windows); the name then lasts a visit.
function remembered(): string | null {
  try {
    return localStorage.getItem("name");
  } catch {
    return null;
  }
}

function remember(name: string): void {
  try {
    localStorage.setItem("name", name);
  } catch {
    // nothing to do
  }
}

export default function Page() {
  const [network, setNetwork] = useState("");
  const [peers, setPeers] = useState<Peer[]>([]);
  const [online, setOnline] = useState(false);
  /** Why there is no connection, when the server said. */
  const [unavailable, setUnavailable] = useState("");
  /** Disconnected because nobody was using the page. The devices shown are those from before. */
  const [paused, setPaused] = useState(false);
  /** Shown instead of the usual status line until the list of devices next changes. */
  const [notice, setNotice] = useState("");
  const [transfers, setTransfers] = useState<Transfer[]>([]);

  const session = useRef<{ signaling: Signaling; transfers: Transfers }>(null);
  // The name lives in its input, as typed: only this browser knows it, so the
  // server renders the field empty and the page fills it in.
  const nameInput = useRef<HTMLInputElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);
  /** Which device the open file dialog is for. */
  const target = useRef<Peer>(undefined);
  // What event handlers read: they can run long after the render that made them.
  const current = useRef({ peers, transfers });
  useEffect(() => {
    current.current = { peers, transfers };
  });

  useEffect(() => {
    const initial = remembered() ?? randomName();
    remember(initial); // keep a generated name across visits too
    const input = nameInput.current!;
    input.value = initial;
    void downloadWorker();

    const signaling = new Signaling(initial, deviceKind(), {
      onHello(self, network) {
        setOnline(true);
        setPaused(false);
        setNetwork(network === "local" ? "Network: local" : `Network: ${network}`);
        // Every new connection says hello; it must not undo a name being typed.
        if (document.activeElement !== input) input.value = self.name;
      },
      onPeers(list) {
        // Every new connection brings the list again, mostly unchanged.
        const before = current.current.peers;
        if (list.length !== before.length || list.some((peer, i) => peer.id !== before[i]!.id)) setNotice("");
        setPeers(list);
      },
      onSignal: (from, data) => transfers.handleSignal(from, data),
      onOffline(reason) {
        setOnline(false);
        setPaused(false);
        setUnavailable(reason ?? "");
        setNotice("");
      },
      onPaused: () => setPaused(true),
    });
    const transfers = new Transfers(signaling, (transfer) => setTransfers((list) => [transfer, ...list]));
    // Setting a transfer up and answering an offer are what need the
    // server. Once the files flow, the two browsers talk to each other.
    signaling.busy = () => current.current.transfers.some(({ status }) => ["connecting", "waiting", "offered"].includes(status));
    session.current = { signaling, transfers };

    // A drop that misses a device must not make the browser open the file.
    const ignore = (event: Event) => event.preventDefault();
    window.addEventListener("dragover", ignore);
    window.addEventListener("drop", ignore);
    const warn = (event: BeforeUnloadEvent) => {
      if (current.current.transfers.some((transfer) => !transfer.finished)) event.preventDefault(); // leaving would cut them off
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      signaling.close();
      window.removeEventListener("dragover", ignore);
      window.removeEventListener("drop", ignore);
      window.removeEventListener("beforeunload", warn);
    };
  }, []);

  const commitName = (input: HTMLInputElement) => {
    const committed = input.value.trim() || randomName();
    input.value = committed;
    remember(committed);
    session.current?.signaling.rename(committed);
  };

  const send = (peer: Peer, selection: Selection) => {
    if (selection.files.length === 0 && selection.dirs.length === 0) {
      setNotice("Nothing to send: that selection is empty.");
    } else if (!current.current.peers.some((p) => p.id === peer.id)) {
      setNotice(`${peer.name} is no longer on the network.`);
    } else {
      session.current?.transfers.send(peer, selection);
    }
  };

  const sendWhenRead = async (peer: Peer, selection: Promise<Selection | null>) => {
    try {
      const result = await selection;
      if (result) send(peer, result);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  };

  const pick = (picker: HTMLInputElement | null, peer: Peer) => {
    target.current = peer;
    picker?.click();
  };

  const picked = (picker: HTMLInputElement) => {
    if (target.current && picker.files) send(target.current, fromInput(picker.files));
    picker.value = ""; // so picking the same thing again fires a change
  };

  let status = "Pick what to send, or drop files and folders onto a device.";
  if (paused) status = "Paused, because nobody was using this page. Move the pointer, tap or press a key to reconnect.";
  else if (!online) status = unavailable || "Connecting…";
  else if (peers.length === 0) {
    status = "No other devices yet. Check that both devices are on the same network. On a hosted site, use IPv4 on both or IPv6 on both.";
  }

  return (
    <>
      <header>
        <h1>
          <img src="/icon.svg" alt="" width="28" height="28" /> file-send-local
        </h1>
        <label className="me">
          <span>This device</span>
          <input
            id="name"
            ref={nameInput}
            maxLength={40}
            autoComplete="off"
            spellCheck={false}
            aria-describedby="network"
            defaultValue=""
            onBlur={(event) => commitName(event.currentTarget)}
            onKeyDown={(event) => event.key === "Enter" && event.currentTarget.blur()}
          />
        </label>
        <p id="network" className="muted">
          {network}
        </p>
      </header>

      <main>
        <section aria-labelledby="devices-title">
          <h2 id="devices-title">Devices on your network</h2>
          <p id="status" className="muted" role="status">
            {paused ? status : notice || status}
          </p>
          <ul id="devices" className="cards" data-paused={paused || undefined}>
            {peers.map((peer) => (
              <Device
                key={peer.id}
                peer={peer}
                onFiles={() => pick(filePicker.current, peer)}
                onFolder={() => void sendWhenRead(peer, pickFolder("read").then((folder) => folder && fromDirectory(folder)))}
                onFileList={() => pick(folderPicker.current, peer)}
                onDropped={(data) => void sendWhenRead(peer, fromDrop(data))}
              />
            ))}
          </ul>
        </section>

        <section aria-labelledby="transfers-title" id="transfers-section" hidden={transfers.length === 0}>
          <h2 id="transfers-title">Transfers</h2>
          <ul id="transfers" className="cards">
            {transfers.map((transfer) => (
              <TransferRow
                key={`${transfer.direction}:${transfer.peer.id}:${transfer.sid}`}
                transfer={transfer}
                onDismiss={() => setTransfers((list) => list.filter((other) => other !== transfer))}
              />
            ))}
          </ul>
        </section>
      </main>

      <footer className="muted">
        Files and folders go directly from one device to the other. Nothing is uploaded to or stored on a server.
      </footer>

      <input ref={filePicker} id="pick-files" type="file" multiple hidden onChange={(event) => picked(event.target)} />
      <input
        ref={folderPicker}
        id="pick-folder"
        type="file"
        hidden
        onChange={(event) => picked(event.target)}
        // Not in React's types: the attribute that makes a file input pick a folder.
        {...{ webkitdirectory: "" }}
      />
    </>
  );
}

function Device(props: {
  peer: Peer;
  onFiles(): void;
  onFolder(): void;
  onFileList(): void;
  onDropped(data: DataTransfer): void;
}) {
  const { peer } = props;
  const [over, setOver] = useState(false);

  const dragOver = (event: DragEvent) => {
    event.preventDefault();
    setOver(true);
  };
  const drop = (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    props.onDropped(event.dataTransfer);
  };

  return (
    <li className={over ? "card device drop" : "card device"} onDragOver={dragOver} onDragLeave={() => setOver(false)} onDrop={drop}>
      <span className={`kind ${peer.kind}`} />
      <strong>{peer.name}</strong>
      <div className="actions">
        <button type="button" className="primary" onClick={props.onFiles}>
          Send files
        </button>
        {canSaveToFolder && (
          <button type="button" onClick={props.onFolder}>
            Send folder
          </button>
        )}
        {canPickFolder && (
          <button type="button" onClick={props.onFileList}>
            Send folder from file list (skips empty folders)
          </button>
        )}
      </div>
    </li>
  );
}
