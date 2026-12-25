// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Main's IPC for recoverable chat deletes (specs/recoverable-deletes.md).
import { access } from "node:fs/promises";
import { app, ipcMain, shell } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { trashTaskRecord } from "./taskRecordTrash.js";

/**
 * Acceptance runs of an unpackaged build can make the Trash refuse a file by creating the file named in
 * `ORVLET_E2E_TRASH_FAIL_MARKER`, to prove that a failed move leaves the chat in place, and can slow the move with
 * `ORVLET_E2E_TRASH_DELAY_MS` to observe the chat taking no input meanwhile. A packaged app ignores both.
 */
async function trashItem(path: string): Promise<void> {
  const marker = !app.isPackaged ? process.env.ORVLET_E2E_TRASH_FAIL_MARKER : undefined;
  const delayMs = !app.isPackaged ? Number(process.env.ORVLET_E2E_TRASH_DELAY_MS) : 0;
  if (Number.isFinite(delayMs) && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, 10_000)));
  if (marker && (await access(marker).then(() => true, () => false))) {
    throw new Error("The Trash refused the file (acceptance test).");
  }
  await shell.trashItem(path);
}

export function registerTaskRecordTrashIpc(): void {
  ipcMain.handle(PlatformChannels.TrashTaskRecord, (_event, payload: unknown) =>
    trashTaskRecord(payload, { tempRoot: () => app.getPath("temp"), trashItem }),
  );
}
