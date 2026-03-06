import "./style.css";
import { formatSize, safePath } from "./paths";
import { Signaling, type Peer } from "./signaling";
import { canSaveToFolder, download, downloadBlocked, downloadWorker, pickFolder, saveToFolder } from "./sink";
import { canPickFolder, fromDirectory, fromDrop, fromInput, type Selection } from "./source";
import { Transfers, type Transfer } from "./transfer";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const nameInput = $<HTMLInputElement>("name");
const networkLabel = $("network");
const statusLine = $("status");
const deviceList = $("devices");
const transferList = $("transfers");
const transferSection = $("transfers-section");
const filePicker = $<HTMLInputElement>("pick-files");
const folderPicker = $<HTMLInputElement>("pick-folder");

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text; // device and file names are never parsed as HTML
  return node;
}

function button(label: string, onClick: () => void, className = ""): HTMLButtonElement {
  const node = el("button", className, label);
  node.type = "button";
  node.onclick = onClick;
  return node;
}

// --- this device -------------------------------------------------------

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

nameInput.value = remembered() ?? randomName();
remember(nameInput.value); // keep a generated name across visits too
nameInput.onchange = () => {
  nameInput.value = nameInput.value.trim() || randomName();
  remember(nameInput.value);
  signaling.rename(nameInput.value);
};

// --- devices -----------------------------------------------------------

let peers: Peer[] = [];
let online = false;
/** Which device the open file dialog is for. */
let target: Peer | undefined;
void downloadWorker();

const signaling = new Signaling(nameInput.value, deviceKind(), {
  onHello(self, network) {
    online = true;
    nameInput.value = self.name;
    networkLabel.textContent = network === "local" ? "Network: local" : `Network: ${network}`;
  },
  onPeers(list) {
    peers = list;
    renderDevices();
  },
  onSignal: (from, data) => transfers.handleSignal(from, data),
  onOffline() {
    online = false;
    renderDevices();
  },
});

const transfers = new Transfers(signaling, showTransfer);

function renderDevices(): void {
  deviceList.replaceChildren(...peers.map(deviceCard));
  if (!online) statusLine.textContent = "Connecting…";
  else if (peers.length === 0) {
    statusLine.textContent = "No other devices yet. Check that both devices are on the same network. On a hosted site, use IPv4 on both or IPv6 on both.";
  } else statusLine.textContent = "Pick what to send, or drop files and folders onto a device.";
}

function deviceCard(peer: Peer): HTMLLIElement {
  const card = el("li", "card device");
  const actions = el("div", "actions");
  actions.append(button("Send files", () => pick(filePicker, peer), "primary"));
  // The folder input cannot see empty folders, so it only stands in for a missing directory picker.
  if (canSaveToFolder) actions.append(button("Send folder", () => void sendDirectory(peer)));
  else if (canPickFolder) actions.append(button("Send folder", () => pick(folderPicker, peer)));
  card.append(el("span", `kind ${peer.kind}`), el("strong", "", peer.name), actions);

  card.ondragover = (event) => {
    event.preventDefault();
    card.classList.add("drop");
  };
  card.ondragleave = () => card.classList.remove("drop");
  card.ondrop = async (event) => {
    event.preventDefault();
    card.classList.remove("drop");
    if (event.dataTransfer) await sendWhenRead(peer, fromDrop(event.dataTransfer));
  };
  return card;
}

async function sendWhenRead(peer: Peer, selection: Promise<Selection | null>): Promise<void> {
  try {
    const result = await selection;
    if (result) send(peer, result);
  } catch (error) {
    statusLine.textContent = error instanceof Error ? error.message : String(error);
  }
}

function sendDirectory(peer: Peer): Promise<void> {
  return sendWhenRead(peer, pickFolder("read").then((folder) => folder && fromDirectory(folder)));
}

function pick(picker: HTMLInputElement, peer: Peer): void {
  target = peer;
  picker.click();
}

for (const picker of [filePicker, folderPicker]) {
  picker.onchange = () => {
    if (target && picker.files) send(target, fromInput(picker.files));
    picker.value = ""; // so picking the same thing again fires a change
  };
}

function send(peer: Peer, selection: Selection): void {
  if (selection.files.length === 0 && selection.dirs.length === 0) {
    statusLine.textContent = "Nothing to send: that selection is empty.";
  } else if (!peers.some((p) => p.id === peer.id)) {
    statusLine.textContent = `${peer.name} is no longer on the network.`;
  } else {
    transfers.send(peer, selection);
  }
}

// A drop that misses a device must not make the browser open the file.
window.addEventListener("dragover", (event) => event.preventDefault());
window.addEventListener("drop", (event) => event.preventDefault());

// --- transfers ---------------------------------------------------------

const running = new Set<Transfer>();
window.addEventListener("beforeunload", (event) => {
  if (running.size > 0) event.preventDefault(); // leaving would cut them off
});

function showTransfer(transfer: Transfer): void {
  const row = el("li", "card transfer");
  const title = el("strong");
  const what = el("p");
  const progress = el("progress");
  const state = el("p", "muted");
  const actions = el("div", "actions");
  row.append(title, what, progress, state, actions);
  /** A problem with this device's own answer, e.g. the folder picker failed. */
  let notice = "";
  let shownStatus: Transfer["status"] | undefined;
  /** Why this page cannot download the transfer, once that is known. */
  let blocked: string | null = null;

  const acceptInto = async (save: () => Promise<void>) => {
    try {
      notice = "";
      await save();
    } catch (error) {
      notice = error instanceof Error ? error.message : String(error);
    }
    update();
  };
  const saveToPickedFolder = () =>
    acceptInto(async () => {
      const folder = await pickFolder();
      if (folder) await transfer.accept((entries) => saveToFolder(folder, entries));
    });
  const saveAsDownload = () =>
    acceptInto(async () => {
      const reason = await downloadBlocked(transfer.size);
      if (reason) throw new Error(reason);
      const name = safePath(transfer.name).replaceAll("/", "_");
      return transfer.accept((entries, signal) => download(name, transfer.single, transfer.size, entries, signal));
    });

  const update = () => {
    const { peer, status, direction, files, size, bytes } = transfer;
    const sending = direction === "send";
    title.textContent = sending ? `To ${peer.name}` : `From ${peer.name}`;
    what.textContent = transfer.name ? `${transfer.name} · ${files} ${files === 1 ? "file" : "files"} · ${formatSize(size)}` : "";
    progress.hidden = status !== "transferring" && status !== "done";
    progress.value = status === "done" ? 1 : size > 0 ? Math.min(bytes / size, 1) : 0;
    row.dataset.status = status;
    if (transfer.finished) running.delete(transfer);
    else running.add(transfer);

    const text: Record<Transfer["status"], string> = {
      connecting: "Connecting…",
      waiting: `Waiting for ${peer.name} to accept…`,
      offered: `${peer.name} wants to send you this.`,
      transferring: `${formatSize(bytes)} of ${formatSize(size)}`,
      done: sending ? "Sent." : "Saved.",
      declined: sending ? `${peer.name} declined.` : "Declined.",
      cancelled: transfer.error || "Cancelled.",
      failed: transfer.error || "The transfer failed.",
    };
    // A notice is about answering the offer; once that is settled the status speaks.
    state.textContent = (status === "offered" && notice) || text[status];
    if (status === "offered" && !notice && blocked) state.textContent += ` ${blocked}`;

    // Progress repaints many times a second. Swapping a button out between
    // press and release would swallow the click, so the buttons are only
    // rebuilt when the status calls for different ones.
    if (status === shownStatus) return;
    shownStatus = status;
    actions.replaceChildren();
    if (status === "offered") {
      void downloadBlocked(transfer.size).then((reason) => {
        blocked = reason;
        update();
      });
      const downloadLabel = transfer.single ? "Download" : "Download as zip";
      if (canSaveToFolder) actions.append(button("Save to folder…", saveToPickedFolder, "primary"));
      actions.append(button(downloadLabel, saveAsDownload, canSaveToFolder ? "" : "primary"));
      actions.append(button("Decline", () => transfer.decline()));
    } else if (!transfer.finished) {
      actions.append(button("Cancel", () => transfer.cancel()));
    } else {
      actions.append(
        button("Dismiss", () => {
          row.remove();
          transferSection.hidden = transferList.childElementCount === 0;
        }),
      );
    }
  };

  // Progress changes with every chunk; repaint at most once a frame.
  let scheduled = false;
  transfer.onChange = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      update();
    });
  };

  update();
  transferList.prepend(row);
  transferSection.hidden = false;
}

renderDevices();
