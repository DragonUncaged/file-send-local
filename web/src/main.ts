import "./style.css";
import { carriesFiles, destination, Outbox } from "./outbox";
import { formatContents, formatSize, safePath } from "./paths";
import { Signaling, type Peer } from "./signaling";
import { canSaveToFolder, download, downloadBlocked, downloadWorker, pickFolder, saveToFolder } from "./sink";
import { canPickFolder, fromDirectory, fromDrop, fromInput } from "./source";
import { Speed, timeLeft } from "./speed";
import { Transfers, type Transfer } from "./transfer";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const nameInput = $<HTMLInputElement>("name");
const networkLabel = $("network");
const statusLine = $("status");
const problemLine = $("problem");
const deviceList = $("devices");
const emptyState = $("empty");
const offerList = $("offers");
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

function icon(name: string): HTMLSpanElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.append(document.createElementNS("http://www.w3.org/2000/svg", "use"));
  const badge = el("span", "badge");
  badge.append(svg);
  setIcon(badge, name);
  return badge;
}

function setIcon(badge: HTMLElement, name: string): void {
  badge.querySelector("use")!.setAttribute("href", `#icon-${name}`);
}

/** Tells screen readers about a change that is only visible on screen. */
function announce(text: string): void {
  const line = el("p", "", text);
  $("announcer").append(line);
  setTimeout(() => line.remove(), 5000);
}

function tell(problem: string): void {
  problemLine.textContent = problem;
  problemLine.hidden = !problem;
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

const canHover = matchMedia("(any-hover: hover)").matches;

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
    networkLabel.textContent = `Network: ${network}`;
  },
  onPeers(list) {
    for (const peer of list) {
      if (!peers.some((p) => p.id === peer.id)) announce(`${peer.name} is on your network.`);
    }
    for (const peer of peers) {
      if (!list.some((p) => p.id === peer.id)) announce(`${peer.name} left.`);
    }
    peers = list;
    outbox.setPeers(list);
    renderDevices();
  },
  onSignal: (from, data) => transfers.handleSignal(from, data),
  onOffline() {
    online = false;
    renderDevices();
  },
});

const transfers = new Transfers(signaling, showTransfer);
const outbox = new Outbox((peer, selection) => transfers.send(peer, selection), scheduleDevices, tell);

type Card = { row: HTMLLIElement; update(peer: Peer | undefined): void };
const cards = new Map<string, Card>();

// Counting files repaints for every file found; once a frame is enough.
let devicesScheduled = false;
function scheduleDevices(): void {
  if (devicesScheduled) return;
  devicesScheduled = true;
  requestAnimationFrame(renderDevices);
}

function renderDevices(): void {
  devicesScheduled = false;
  // Cards stay the same elements, so a press, the focus or a drag that is on
  // one survives other devices coming and going.
  for (const peer of peers) {
    let card = cards.get(peer.id);
    if (!card) {
      card = deviceCard(peer);
      cards.set(peer.id, card);
      deviceList.append(card.row);
    }
    card.update(peer);
  }
  for (const [id, card] of cards) {
    if (peers.some((p) => p.id === id)) continue;
    if (dragging) {
      // Removing it now would slide another device under the pointer.
      card.update(undefined);
    } else {
      const focused = card.row.contains(document.activeElement);
      card.row.remove();
      cards.delete(id);
      if (focused) $("devices-title").focus();
    }
  }

  emptyState.hidden = !online || cards.size > 0;
  if (!online) statusLine.textContent = "Connecting…";
  else if (peers.length > 0 && !outbox.choosing) {
    statusLine.textContent = canHover ? "Pick what to send, or drop files and folders anywhere on this page." : "Pick what to send.";
  } else statusLine.textContent = "";
  statusLine.hidden = !statusLine.textContent;
  renderHeld();
  renderDrag();
}

function deviceCard(peer: Peer): Card {
  const row = el("li", "card device");
  row.dataset.peer = peer.id;
  const badge = icon(peer.kind);
  const about = el("div", "about");
  const name = el("strong");
  const kind = el("p", "muted");
  about.append(name, kind);

  const actions = el("div", "actions");
  const sendButtons = [button("Send files", () => pick(filePicker, peer), "primary")];
  // The folder input cannot see empty folders, so it only stands in for a missing directory picker.
  if (canSaveToFolder) sendButtons.push(button("Send folder", () => void sendDirectory(peer)));
  else if (canPickFolder) sendButtons.push(button("Send folder", () => pick(folderPicker, peer)));
  const chooseButton = button("Send here", () => outbox.sendHeld(peer), "primary");
  actions.append(...sendButtons, chooseButton);
  row.append(badge, about, actions);

  return {
    row,
    update(now) {
      row.classList.toggle("gone", !now);
      if (!now) {
        kind.textContent = "No longer connected";
        return;
      }
      peer = now;
      name.textContent = peer.name;
      kind.textContent = { desktop: "Computer", phone: "Phone", tablet: "Tablet" }[peer.kind];
      for (const node of sendButtons) {
        node.hidden = outbox.choosing;
        node.setAttribute("aria-label", `${node.textContent} to ${peer.name}`);
      }
      chooseButton.hidden = !outbox.choosing;
      chooseButton.disabled = outbox.reading?.to === null;
      chooseButton.setAttribute("aria-label", `Send here, to ${peer.name}`);
    },
  };
}

async function sendDirectory(peer: Peer): Promise<void> {
  try {
    const folder = await pickFolder("read");
    if (folder) await outbox.add(peer, (found, signal) => fromDirectory(folder, found, signal));
  } catch (error) {
    tell(error instanceof Error ? error.message : String(error));
  }
}

function pick(picker: HTMLInputElement, peer: Peer): void {
  target = peer;
  picker.click();
}

for (const picker of [filePicker, folderPicker]) {
  picker.onchange = () => {
    if (target && picker.files) {
      const selection = fromInput(picker.files);
      void outbox.add(target, async () => selection);
    }
    picker.value = ""; // so picking the same thing again fires a change
  };
}

const localOnly = /^(localhost|127\..*|\[::1\])$/.test(location.hostname);
$("address").textContent = localOnly
  ? `${location.protocol}//<this computer's IP address>${location.port && `:${location.port}`}`
  : location.origin;
$("address-hint").hidden = !localOnly;

// --- what waits for a device -------------------------------------------

const heldPanel = $("held");
const heldClear = $("held-clear");
heldClear.onclick = () => {
  outbox.clear();
  $("devices-title").focus();
};
let shownHeld: Outbox["held"] = null;

function renderHeld(): void {
  const { held, reading } = outbox;
  heldPanel.hidden = !held && !reading;
  if (reading) {
    $("held-name").textContent = "Reading what you chose…";
    $("held-contents").textContent = `${reading.files.toLocaleString("en")} files so far`;
    $("held-hint").textContent = reading.to ? `It goes to ${reading.to.name} next.` : "You can choose a device when this is done.";
  } else if (held) {
    $("held-name").textContent = held.name;
    $("held-contents").textContent = formatContents(held.files.length, held.size);
    $("held-hint").textContent = peers.length > 0 ? "Ready. Which device should get it?" : "Ready to send. Choose a device when one appears.";
  }
  heldClear.textContent = reading ? "Cancel" : "Clear";
  if (held && held !== shownHeld) {
    announce(`${held.name} is ready to send. Choose a device.`);
    heldPanel.scrollIntoView({ block: "nearest" });
  }
  shownHeld = held;
}

// --- drag and drop -----------------------------------------------------

/** Files are being dragged over the page; card is the device under them. */
let dragging: { card: string | undefined } | null = null;
let dragEnd: ReturnType<typeof setTimeout> | undefined;

function renderDrag(): void {
  const to = dragging && destination(peers, dragging.card);
  for (const [id, { row }] of cards) row.classList.toggle("drop", id === to?.id);
  $("drop-frame").hidden = !dragging;
  if (to) $("drop-hint").textContent = `Drop to send to ${to.name}`;
  else if (peers.length > 0) $("drop-hint").textContent = "Drop, then choose a device";
  else $("drop-hint").textContent = "Drop to have it ready when a device appears";
}

function setDragging(next: typeof dragging): void {
  clearTimeout(dragEnd);
  const changed = dragging?.card !== next?.card || !dragging !== !next;
  dragging = next;
  if (changed) renderDevices(); // also drops the cards of devices that left meanwhile
}

function onDrag(event: DragEvent): void {
  if (!event.dataTransfer) return;
  if (carriesFiles(event.dataTransfer)) {
    event.dataTransfer.dropEffect = "copy";
    setDragging({ card: cardUnder(event) });
  } else if (event.target instanceof HTMLInputElement) {
    return; // text may be dropped into the name
  } else {
    event.dataTransfer.dropEffect = "none"; // and a link must not replace the page
  }
  event.preventDefault();
}

function cardUnder(event: DragEvent): string | undefined {
  return event.target instanceof Element ? event.target.closest<HTMLElement>("[data-peer]")?.dataset.peer : undefined;
}

window.addEventListener("dragenter", onDrag);
window.addEventListener("dragover", onDrag);
// Moving between two elements also fires dragleave, followed at once by a
// dragover. Only when none follows has the drag left the window or ended.
window.addEventListener("dragleave", () => {
  clearTimeout(dragEnd);
  dragEnd = setTimeout(() => setDragging(null), 100);
});
// Browsers send no pointer events during a drag, so one means it is over.
window.addEventListener("pointermove", () => setDragging(null));
window.addEventListener("drop", (event) => {
  const data = event.dataTransfer;
  if (!data || !carriesFiles(data)) return;
  event.preventDefault();
  const to = destination(peers, cardUnder(event));
  setDragging(null);
  void outbox.add(to, (found, signal) => fromDrop(data, found, signal));
});

// --- transfers ---------------------------------------------------------

const running = new Set<Transfer>();
window.addEventListener("beforeunload", (event) => {
  if (running.size > 0) event.preventDefault(); // leaving would cut them off
});

function showTransfer(transfer: Transfer): void {
  const { peer } = transfer;
  const sending = transfer.direction === "send";
  const row = el("li", "card transfer");
  row.tabIndex = -1;
  const badge = icon(sending ? "send" : "receive");
  const about = el("div", "about");
  const title = el("p", "muted");
  const name = el("strong");
  const contents = el("p", "muted");
  const progress = el("progress");
  const state = el("p", "state");
  const actions = el("div", "actions");
  about.append(title, name, contents, progress, state);
  row.append(badge, about, actions);
  /** A problem with this device's own answer, e.g. the folder picker failed. */
  let notice = "";
  let shownStatus: Transfer["status"] | undefined;
  /** Why this page cannot download the transfer, once that is known. */
  let blocked: string | null = null;
  const speed = new Speed();
  let pace = "";
  let ticker: ReturnType<typeof setInterval> | undefined;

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

  // On a clock rather than with the progress, so a stall shows as one.
  const measure = () => {
    speed.add(performance.now(), transfer.bytes);
    const rate = speed.current;
    if (rate === undefined) pace = "";
    else if (rate === 0) pace = " · stalled";
    else pace = ` · ${formatSize(rate)}/s · ${timeLeft(transfer.size - transfer.bytes, rate)}`;
    update();
  };

  const update = () => {
    const { status, files, size, bytes } = transfer;
    title.textContent = status === "offered" ? `${peer.name} wants to send you` : sending ? `To ${peer.name}` : `From ${peer.name}`;
    name.textContent = transfer.name;
    contents.textContent = transfer.name && formatContents(files, size);
    progress.hidden = status !== "transferring";
    progress.value = size > 0 ? Math.min(bytes / size, 1) : 0;
    progress.setAttribute("aria-label", `Progress of ${transfer.name}`);

    const text: Record<Transfer["status"], string> = {
      connecting: "Connecting…",
      waiting: `Waiting for ${peer.name} to accept…`,
      offered: "",
      transferring: `${formatSize(bytes)} of ${formatSize(size)}${pace}`,
      done: sending ? "Sent." : "Saved.",
      declined: sending ? `${peer.name} declined.` : "Declined.",
      cancelled: transfer.error || "Cancelled.",
      failed: transfer.error || "The transfer failed.",
    };
    // A notice is about answering the offer; once that is settled the status speaks.
    state.textContent = (status === "offered" && (notice || blocked)) || text[status];

    // Progress repaints many times a second. Swapping a button out between
    // press and release would swallow the click, so the buttons are only
    // rebuilt when the status calls for different ones.
    if (status === shownStatus) return;
    shownStatus = status;
    row.dataset.status = status;
    if (transfer.finished) running.delete(transfer);
    else running.add(transfer);
    clearInterval(ticker);
    if (status === "transferring") {
      ticker = setInterval(measure, 500);
      measure();
    }

    const focused = row.contains(document.activeElement);
    actions.replaceChildren();
    if (status === "offered") {
      announce(`${peer.name} wants to send you ${transfer.name}, ${formatContents(files, size)}.`);
      void downloadBlocked(size).then((reason) => {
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
      setIcon(badge, status === "done" ? "done" : status === "failed" ? "failed" : "stopped");
      announce(`${state.textContent} ${transfer.name}, ${sending ? "to" : "from"} ${peer.name}.`);
      actions.append(
        button("Dismiss", () => {
          row.remove();
          transferSection.hidden = transferList.childElementCount === 0;
          $(transferSection.hidden ? "devices-title" : "transfers-title").focus();
        }),
      );
    }

    // What needs an answer goes above everything else on the page.
    const list = !sending && (status === "connecting" || status === "offered") ? offerList : transferList;
    const moved = row.parentElement !== list;
    if (moved) list.prepend(row);
    transferSection.hidden = transferList.childElementCount === 0;
    if (focused) row.focus({ preventScroll: true }); // its buttons are gone; keep the place
    // Just sent or accepted here: show it, on a phone it starts below the fold.
    // By "waiting" the row has grown to its full height.
    if (status === "waiting" || (moved && list === transferList && !transfer.finished)) row.scrollIntoView({ block: "nearest" });
    const waiting = offerList.querySelectorAll('[data-status="offered"]').length;
    document.title = waiting > 0 ? `(${waiting}) file-send-local` : "file-send-local";
  };

  // Progress changes with every chunk; repaint at most once a frame. A new
  // status shows at once: a tab in the background gets no frames, and that is
  // where an offer has to reach the tab's title.
  let scheduled = false;
  transfer.onChange = () => {
    if (transfer.status !== shownStatus) return update();
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      update();
    });
  };

  update();
  transfer.onChange(); // the name is only set once this returns
}

renderDevices();
