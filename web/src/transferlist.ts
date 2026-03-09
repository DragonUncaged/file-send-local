// The offers and transfers on the page: a card for each device that waits for
// an answer here, and a row for each transfer, in the order of its line.

import { formatContents, formatSize, safePath } from "./paths";
import { formatFinished, formatPlace, formatProgress, fraction, Total } from "./progress";
import type { Queue } from "./queue";
import type { Peer } from "./signaling";
import { canSaveToFolder, download, downloadBlocked, pickFolder, saveToFolder } from "./sink";
import { Speed, timeLeft } from "./speed";
import type { Status, Transfer } from "./transfer";
import { $, announce, button, el, icon, part, setIcon, showParts, type Part } from "./ui";

const offerList = $("offers");
const transferList = $("transfers");
const transferSection = $("transfers-section");
const MEASURE_EVERY = 500;
/** What happens this close together is announced as one. */
const ANNOUNCE_AFTER = 300;

type Row = {
  node: HTMLLIElement;
  /** Repaints it; without a new status only what progress changes. */
  update(): void;
  measure(now: number): void;
};

export class TransferList {
  /** Every transfer that is not over or still has a row, oldest first. */
  private transfers = new Map<Transfer, { shown?: Status; row?: Row; scheduled?: boolean }>();
  private offers = new Map<string, OfferCard>();
  /** Downloads that start later, without a press of their own. */
  private laterDownloads = new Set<Transfer>();
  private totals = { send: new Total(), receive: new Total() };
  private ticker?: ReturnType<typeof setInterval>;

  constructor(
    private queue: Queue<Transfer>,
    /** The person may be about to pick another device, so the page must not scroll away. */
    private choosing: () => boolean,
  ) {}

  /** Leaving the page would cut something off. */
  get busy(): boolean {
    return [...this.transfers.keys()].some((t) => !t.finished);
  }

  add(transfer: Transfer): void {
    this.transfers.set(transfer, {});
    transfer.onChange = () => this.changed(transfer);
    this.refresh();
  }

  // Progress changes with every chunk; repaint at most once a frame. A new
  // status shows at once: a tab in the background gets no frames, and that is
  // where an offer has to reach the tab's title. It also changes what the
  // others say about their place in the line.
  private changed(transfer: Transfer): void {
    const entry = this.transfers.get(transfer);
    if (!entry || transfer.status !== entry.shown || transfer.finished) return this.refresh();
    if (entry.scheduled) return;
    entry.scheduled = true;
    requestAnimationFrame(() => {
      entry.scheduled = false;
      entry.row?.update();
      this.showTotals(); // with the row, or it would show less than its own part
    });
  }

  private refresh(): void {
    // The rows that take over from an offer card also take over its focus.
    const focused = offerList.contains(document.activeElement) ? document.activeElement : null;
    const added: HTMLElement[] = [];
    for (const [transfer, entry] of this.transfers) {
      const { status, direction } = transfer;
      entry.shown = status;
      if (!transfer.finished && (direction === "send" || status === "accepted" || status === "transferring")) this.totals[direction].add(transfer);
      if (status === "removed") {
        if (!transfer.lost) announce(`${transfer.name} was removed.`);
        this.forget(transfer);
        continue;
      }
      if (direction === "receive" && (status === "connecting" || status === "offered")) {
        this.offerCard(transfer.peer);
      } else if (!entry.row) {
        entry.row = transferRow(transfer, this.queue, () => this.forget(transfer));
        this.insert(transfer, entry.row.node);
        if (!transfer.finished) added.push(entry.row.node);
      }
      entry.row?.update();
    }

    for (const [id, card] of this.offers) {
      if (card.update()) continue;
      card.node.remove();
      this.offers.delete(id);
    }
    transferSection.hidden = transferList.childElementCount === 0;
    const waiting = [...this.transfers.keys()].filter((t) => t.status === "offered").length;
    document.title = waiting > 0 ? `(${waiting}) file-send-local` : "file-send-local";

    const now = document.activeElement;
    if (focused && (!now || now === document.body || now.getClientRects().length === 0)) {
      const next = added[0] ?? offerList.querySelector<HTMLElement>(".card") ?? $("devices-title");
      next.focus({ preventScroll: true });
    }
    // Just sent or accepted here: show it, on a phone it starts below the fold.
    if (!this.choosing()) added.at(-1)?.scrollIntoView({ block: "nearest" });
    this.showTotals();
    this.showDownloadHint();
    this.tick();
  }

  /**
   * Chrome asks before a page starts a second download on its own. Until it
   * is answered nothing moves, and nothing on the page would say why.
   */
  private showDownloadHint(): void {
    for (const transfer of this.laterDownloads) if (transfer.finished) this.laterDownloads.delete(transfer);
    const hint = $("download-hint");
    if (hint.hidden && this.laterDownloads.size > 0) announce(hint.textContent);
    hint.hidden = this.laterDownloads.size === 0;
  }

  private offerCard(peer: Peer): void {
    if (this.offers.has(peer.id)) return;
    const card = new OfferCard(
      peer,
      () => [...this.transfers.keys()].filter((t) => t.direction === "receive" && t.peer.id === peer.id),
      (transfer) => {
        if (this.queue.ahead(transfer) !== undefined) this.laterDownloads.add(transfer);
        this.showDownloadHint();
      },
      (transfer) => this.transfers.delete(transfer),
    );
    this.offers.set(peer.id, card);
    offerList.append(card.node);
  }

  /** Puts a new row where its transfer is in the line, and a new line on top. */
  private insert(transfer: Transfer, node: HTMLElement): void {
    const line = this.queue.items(transfer.peer, transfer.direction);
    const row = (t: Transfer) => this.transfers.get(t)?.row?.node;
    const index = line.indexOf(transfer);
    const before = line.slice(0, Math.max(index, 0)).findLast(row);
    const after = line.slice(index + 1).find(row);
    if (before) row(before)!.after(node);
    else if (after) row(after)!.before(node);
    else transferList.prepend(node);
  }

  private forget(transfer: Transfer): void {
    const node = this.transfers.get(transfer)?.row?.node;
    this.transfers.delete(transfer);
    if (!node) return;
    const focused = node.contains(document.activeElement);
    const next = (node.nextElementSibling ?? node.previousElementSibling) as HTMLElement | null;
    node.remove();
    transferSection.hidden = transferList.childElementCount === 0;
    if (focused) (next ?? $("devices-title")).focus();
  }

  /** Speeds run on a clock rather than with the progress, so a stall shows as one. */
  private tick(): void {
    if (!this.busy) {
      clearInterval(this.ticker);
      this.ticker = undefined;
      return;
    }
    this.ticker ??= setInterval(() => {
      const now = performance.now();
      for (const { row } of this.transfers.values()) row?.measure(now);
      for (const total of Object.values(this.totals)) total.measure(now);
      this.showTotals();
    }, MEASURE_EVERY);
  }

  private showTotals(): void {
    for (const direction of ["send", "receive"] as const) {
      const line = $(`${direction}-total`);
      line.textContent = this.totals[direction].describe(direction);
      line.hidden = !line.textContent;
    }
  }
}

function transferRow(transfer: Transfer, queue: Queue<Transfer>, dismiss: () => void): Row {
  const { peer } = transfer;
  const sending = transfer.direction === "send";
  const node = el("li", "card transfer");
  node.tabIndex = -1;
  const badge = icon(sending ? "send" : "receive");
  const about = el("div", "about");
  const progress = el("progress");
  const state = el("p", "state");
  const actions = el("div", "actions");
  about.append(
    el("p", "muted", sending ? `To ${peer.name}` : `From ${peer.name}`),
    el("strong", "", transfer.name),
    el("p", "muted", transfer.name && formatContents(transfer.files, transfer.size)),
    progress,
    state,
  );
  progress.setAttribute("aria-label", `Progress of ${transfer.name}`);
  node.append(badge, about, actions);
  const stop = button("Cancel", () => (sending && queue.ahead(transfer) !== undefined ? transfer.remove() : transfer.cancel()));
  actions.append(stop);

  let shown: Status | undefined;
  const speed = new Speed();
  let pace: string[] = [];

  const update = () => {
    const { status } = transfer;
    const ahead = queue.ahead(transfer);
    // Alone in its line there is no turn to wait for, only a moment to pass.
    const running = status === "transferring" || (status === "accepted" && ahead === undefined);
    progress.hidden = !running;
    progress.value = fraction(transfer);
    if (running) state.textContent = formatProgress(transfer, pace);
    else if (ahead === undefined) state.textContent = outcome(transfer);
    else if (!sending) state.textContent = "Waiting for its turn";
    else state.textContent = (status === "waiting" ? `Waiting for ${peer.name} to accept · ` : "Waiting, ") + formatPlace(ahead);

    // Progress repaints many times a second. Swapping a button out between
    // press and release would swallow the click, so it stays until the end.
    if (!transfer.finished) {
      const label = sending && ahead !== undefined ? "Remove" : "Cancel";
      if (stop.textContent !== label) stop.textContent = label;
      stop.setAttribute("aria-label", `${label} ${transfer.name}`);
    }
    if (status === shown) return;
    shown = status;
    node.dataset.status = status;
    if (!transfer.finished) return;

    setIcon(badge, status === "done" ? "done" : status === "failed" ? "failed" : "stopped");
    // When a device leaves, the first item goes on to speak for the others.
    setTimeout(() => {
      if (transfer.status === "removed") return;
      const what = status === "done" ? (sending ? "Sent." : "Saved.") : outcome(transfer);
      announce(`${what} ${transfer.name}, ${sending ? "to" : "from"} ${peer.name}.`);
    }, ANNOUNCE_AFTER);
    const focused = node.contains(document.activeElement);
    const close = button("Dismiss", dismiss);
    close.setAttribute("aria-label", `Dismiss ${transfer.name}`);
    actions.replaceChildren(close);
    if (focused) node.focus({ preventScroll: true }); // its button is gone; keep the place
  };

  const measure = (now: number) => {
    if (transfer.status !== "transferring") return;
    speed.add(now, transfer.bytes);
    const rate = speed.current;
    if (rate === undefined || transfer.size === 0) pace = [];
    else if (rate === 0) pace = ["stalled"];
    else pace = [`${formatSize(rate)}/s`, timeLeft(transfer.size - transfer.bytes, rate)];
    update();
  };
  return { node, update, measure };
}

/** What a transfer says when it is not running and does not wait in a line. */
function outcome(transfer: Transfer): string {
  const { status, peer, error, size, duration } = transfer;
  const sending = transfer.direction === "send";
  switch (status) {
    case "queued":
    case "connecting":
      return "Connecting…";
    case "waiting":
      return `Waiting for ${peer.name} to accept…`;
    case "done":
      return formatFinished(sending ? "Sent" : "Saved", size, duration);
    case "declined":
      return sending ? `${peer.name} declined.` : "Declined.";
    case "cancelled":
      return error || "Cancelled.";
    default:
      return error || "The transfer failed.";
  }
}

/**
 * Everything one device offers, with one answer for all of it. The buttons
 * stay the same elements above the list, so another offer that arrives does
 * not push them away from under the pointer.
 */
class OfferCard {
  readonly node = el("li", "card offer");
  private title = el("p", "muted");
  private name = el("strong");
  private contents = el("p", "muted");
  private state = el("p", "state");
  private save = button("", () => void this.saveToPickedFolder(), "primary");
  private download = button("", () => void this.saveAsDownloads(), canSaveToFolder ? "" : "primary");
  private refuse = button("", () => this.decline(this.offered));
  private stop = button("Cancel", () => this.incoming().forEach((t) => t.cancel()));
  private list = el("ul", "parts");
  private parts = new Map<Transfer, Part>();
  /** Why something cannot be received, or what went wrong with the answer. */
  private problems = new Map<Transfer, string>();
  private notice = "";
  private known = new Set<Transfer>();
  private unannounced: Transfer[] = [];

  constructor(
    private peer: Peer,
    private incoming: () => Transfer[],
    private onDownload: (transfer: Transfer) => void,
    private forget: (transfer: Transfer) => void,
  ) {
    this.node.tabIndex = -1;
    const about = el("div", "about");
    about.append(this.title, this.name, this.contents, this.state);
    const actions = el("div", "actions");
    if (canSaveToFolder) actions.append(this.save);
    actions.append(this.download, this.refuse, this.stop);
    this.node.append(icon("receive"), about, actions, this.list);
  }

  private get offered(): Transfer[] {
    return this.incoming().filter((t) => t.status === "offered");
  }

  /** Returns whether there is still anything to answer. */
  update(): boolean {
    const { offered, peer } = this;
    const [first] = offered;
    const several = offered.length > 1;
    for (const transfer of offered) this.meet(transfer);

    this.title.textContent = first ? `${peer.name} wants to send you` : `From ${peer.name}`;
    this.name.textContent = several ? `${offered.length} items` : (first?.name ?? "");
    const files = offered.reduce((sum, t) => sum + t.files, 0);
    const size = offered.reduce((sum, t) => sum + t.size, 0);
    this.contents.textContent = first ? formatContents(files, size) : "";
    this.state.textContent = first ? this.notice || (several ? "" : (this.problems.get(first) ?? "")) : "Connecting…";
    this.node.dataset.status = first ? "offered" : "connecting";

    this.save.textContent = several ? "Save all to folder…" : "Save to folder…";
    this.download.textContent = several ? "Download all" : first?.single ? "Download" : "Download as zip";
    this.refuse.textContent = several ? "Decline all" : "Decline";
    for (const node of [this.save, this.download, this.refuse]) node.hidden = !first;
    this.stop.hidden = Boolean(first);

    this.list.hidden = !several;
    showParts(this.list, this.parts, several ? offered : [], (t) => part("Decline", () => this.decline([t])), this.node);
    for (const [transfer, { name, contents, button }] of this.parts) {
      name.textContent = transfer.name;
      contents.textContent = [formatContents(transfer.files, transfer.size), this.problems.get(transfer)].filter(Boolean).join(". ");
      button.setAttribute("aria-label", `Decline ${transfer.name}`);
    }
    return this.incoming().some((t) => t.status === "offered" || t.status === "connecting");
  }

  /** A new offer: tell about it, and find out whether it can be downloaded. */
  private meet(transfer: Transfer): void {
    if (this.known.has(transfer)) return;
    this.known.add(transfer);
    void downloadBlocked(transfer.size).then((reason) => {
      if (reason) this.problems.set(transfer, reason);
      this.update();
    });
    if (this.unannounced.push(transfer) > 1) return;
    setTimeout(() => {
      const offers = this.unannounced.splice(0).filter((t) => t.status === "offered");
      const [first] = offers;
      if (!first) return;
      const what = offers.length > 1
        ? `${offers.length} items: ${offers.map((t) => t.name).join(", ")}`
        : `${first.name}, ${formatContents(first.files, first.size)}`;
      announce(`${this.peer.name} wants to send you ${what}.`);
    }, ANNOUNCE_AFTER);
  }

  // Both answers cover what was on the card when the button was pressed, not
  // what arrives while the folder is being picked.

  private async saveToPickedFolder(): Promise<void> {
    const chosen = this.offered;
    this.notice = "";
    try {
      const folder = await pickFolder();
      if (folder) for (const transfer of chosen) void transfer.accept((entries) => saveToFolder(folder, entries));
    } catch (error) {
      this.notice = error instanceof Error ? error.message : String(error);
    }
    this.update();
  }

  private async saveAsDownloads(): Promise<void> {
    const chosen = this.offered;
    this.notice = "";
    const reasons = await Promise.all(chosen.map((t) => downloadBlocked(t.size)));
    chosen.forEach((transfer, index) => {
      const reason = reasons[index];
      if (reason) {
        this.problems.set(transfer, reason);
        return;
      }
      const name = safePath(transfer.name).replaceAll("/", "_");
      void transfer.accept((entries, signal) => download(name, transfer.single, transfer.size, entries, signal));
      this.onDownload(transfer);
    });
    this.update();
  }

  private decline(transfers: Transfer[]): void {
    // One refused offer leaves a row that says so. Out of several, that would
    // only be a pile of rows to dismiss.
    const several = this.offered.length > 1;
    for (const transfer of transfers) {
      if (several) {
        this.forget(transfer);
        announce(`Declined ${transfer.name}.`);
      }
      transfer.decline();
    }
    this.update();
  }
}
