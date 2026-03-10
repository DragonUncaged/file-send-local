import "./style.css";
import { carriesFiles, destination, Outbox, type Chosen } from "./outbox";
import { formatContents } from "./paths";
import { Signaling, type Peer } from "./signaling";
import { canSaveToFolder, downloadWorker, pickFolder } from "./sink";
import { canPickFolder, fromDirectory, fromDrop, fromInput } from "./source";
import { Transfers } from "./transfer";
import { TransferList } from "./transferlist";
import { $, announce, button, el, icon, part, showParts, type Part } from "./ui";

const nameInput = $<HTMLInputElement>("name");
const networkLabel = $("network");
const statusLine = $("status");
const problemLine = $("problem");
const deviceList = $("devices");
const emptyState = $("empty");
const filePicker = $<HTMLInputElement>("pick-files");
const folderPicker = $<HTMLInputElement>("pick-folder");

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
    transfers.queue.setPeers(online ? list : null);
    renderDevices();
  },
  onSignal: (from, data) => transfers.handleSignal(from, data),
  onOffline() {
    online = false;
    renderDevices();
  },
});

const transfers = new Transfers(signaling, (transfer) => transferList.add(transfer));
const transferList = new TransferList(transfers.queue, () => outbox.choosing);
const outbox = new Outbox((peer) => transfers.reserve(peer), scheduleDevices, tell);
window.addEventListener("beforeunload", (event) => {
  if (transferList.busy || outbox.onTheirWay.length > 0) event.preventDefault(); // leaving would cut them off
});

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
      const added = outbox.goingTo.some((p) => p.id === peer.id);
      chooseButton.hidden = !outbox.choosing;
      chooseButton.textContent = added ? "Added" : "Send here";
      chooseButton.classList.toggle("primary", !added);
      // Not disabled, which would lose the focus of whoever just pressed it.
      chooseButton.setAttribute("aria-disabled", String(added));
      chooseButton.setAttribute("aria-label", `${chooseButton.textContent}, to ${peer.name}`);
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
const heldParts = new Map<Chosen, Part>();
let announced: readonly Chosen[] = [];

/** Everything in the panel: what waits for a device, then what is still read for one. */
function heldItems(): Chosen[] {
  return [...outbox.waiting, ...outbox.onTheirWay];
}

$("held-clear").onclick = () => {
  if (outbox.goingTo.length > 0) outbox.clear();
  else heldItems().forEach((chosen) => outbox.remove(chosen));
  $("devices-title").focus();
};

function describeChosen({ selection, files }: Chosen): string {
  return selection ? formatContents(files, selection.size) : `${files.toLocaleString("en")} files so far`;
}

function names(peers: readonly { name: string }[]): string {
  const all = peers.map((p) => p.name);
  return all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : (all[0] ?? "");
}

function heldHint(items: Chosen[]): string {
  const { waiting, goingTo } = outbox;
  const them = waiting.length > 1 ? "them" : "it";
  if (goingTo.length > 0) return `Going to ${names(goingTo)}. Tap another device to send ${them} there too.`;
  if (waiting.length === 0) return items.length > 1 ? "" : `It goes to ${names(items[0]!.places.map((p) => p.peer))} next.`;
  if (peers.length === 0) return "Ready to send. Choose a device when one appears.";
  return waiting.every((w) => w.selection) ? `Ready. Which device should get ${them}?` : `Which device should get ${them}?`;
}

function renderHeld(): void {
  const items = heldItems();
  const [first] = items;
  const { waiting, goingTo } = outbox;
  const several = items.length > 1;
  heldPanel.hidden = !first;
  if (first) {
    const read = items.flatMap((item) => item.selection ?? []);
    const files = items.reduce((sum, item) => sum + item.files, 0);
    $("held-name").textContent = several ? `${items.length} items` : (first.selection?.name ?? "Reading what you chose…");
    $("held-contents").textContent = !several
      ? describeChosen(first)
      : read.length === items.length
        ? formatContents(files, read.reduce((sum, s) => sum + s.size, 0))
        : `${files.toLocaleString("en")} files so far`;
    $("held-hint").textContent = heldHint(items);
    $("held-clear").textContent = goingTo.length > 0 ? "Done" : several ? "Clear all" : first.selection ? "Clear" : "Cancel";
  }

  showParts($("held-parts"), heldParts, several ? items : [], (chosen) => part("Remove", () => outbox.remove(chosen)), $("held-clear"));
  $("held-parts").hidden = !several;
  for (const [chosen, { name, contents, button }] of heldParts) {
    const to = names(chosen.places.map((p) => p.peer));
    name.textContent = chosen.selection?.name ?? "Reading…";
    contents.textContent = describeChosen(chosen) + (to && !outbox.waiting.includes(chosen) ? `, for ${to}` : "");
    // What a device already has in its line is removed there.
    button.hidden = goingTo.length > 0 && Boolean(chosen.selection);
    button.textContent = chosen.selection ? "Remove" : "Cancel";
    button.setAttribute("aria-label", `${button.textContent} ${name.textContent}`);
  }

  const ready = waiting.filter((w) => w.selection);
  for (const chosen of ready) {
    if (announced.includes(chosen)) continue;
    announce(`${chosen.selection!.name} is ready to send. Choose a device.`);
    heldPanel.scrollIntoView({ block: "nearest" });
  }
  announced = ready;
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

renderDevices();
