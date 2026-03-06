"use client";

import { useEffect, useReducer, useState } from "react";
import { formatSize, safePath } from "@/lib/client/paths";
import { canSaveToFolder, download, downloadBlocked, pickFolder, saveToFolder } from "@/lib/client/sink";
import type { Transfer } from "@/lib/client/transfer";

/** One transfer: what it is, how far along, and what can be done about it. */
export function TransferRow({ transfer, onDismiss }: { transfer: Transfer; onDismiss(): void }) {
  const [, repaint] = useReducer((count: number) => count + 1, 0);
  /** A problem with this device's own answer, e.g. the folder picker failed. */
  const [notice, setNotice] = useState("");
  /** Why this page cannot download the transfer, once that is known. */
  const [blocked, setBlocked] = useState<string | null>(null);
  const { peer, status, direction, files, size, bytes } = transfer;
  const sending = direction === "send";

  useEffect(() => {
    // Progress changes with every chunk; repaint at most once a frame.
    let frame = 0;
    const changed = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        repaint();
      });
    };
    const unwatch = transfer.watch(changed);
    changed(); // it may have moved on since it was first drawn
    return () => {
      unwatch();
      cancelAnimationFrame(frame);
    };
  }, [transfer]);

  useEffect(() => {
    if (status !== "offered") return;
    let wanted = true;
    void downloadBlocked(transfer.size).then((reason) => wanted && setBlocked(reason));
    return () => {
      wanted = false;
    };
  }, [status, transfer]);

  const acceptInto = async (save: () => Promise<void>) => {
    try {
      setNotice("");
      await save();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
    repaint();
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
  let state = (status === "offered" && notice) || text[status];
  if (status === "offered" && !notice && blocked) state += ` ${blocked}`;

  return (
    <li className="card transfer" data-status={status}>
      <strong>{sending ? `To ${peer.name}` : `From ${peer.name}`}</strong>
      <p>{transfer.name ? `${transfer.name} · ${files} ${files === 1 ? "file" : "files"} · ${formatSize(size)}` : ""}</p>
      <progress
        hidden={status !== "transferring" && status !== "done"}
        value={status === "done" ? 1 : size > 0 ? Math.min(bytes / size, 1) : 0}
      />
      <p className="muted">{state}</p>
      <div className="actions">
        {status === "offered" ? (
          <>
            {canSaveToFolder && (
              <button type="button" className="primary" onClick={() => void saveToPickedFolder()}>
                Save to folder…
              </button>
            )}
            <button type="button" className={canSaveToFolder ? undefined : "primary"} onClick={() => void saveAsDownload()}>
              {transfer.single ? "Download" : "Download as zip"}
            </button>
            <button type="button" onClick={() => transfer.decline()}>
              Decline
            </button>
          </>
        ) : !transfer.finished ? (
          <button type="button" onClick={() => transfer.cancel()}>
            Cancel
          </button>
        ) : (
          <button type="button" onClick={onDismiss}>
            Dismiss
          </button>
        )}
      </div>
    </li>
  );
}
