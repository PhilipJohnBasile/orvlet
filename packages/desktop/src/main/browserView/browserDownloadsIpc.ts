// IPC for the built-in browser's download history (specs/browser-use.md, "Download history").
import { BrowserWindow, ipcMain, shell } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import type { BrowserDownloadHistory } from "./browserDownloadHistory.js";

let current: BrowserDownloadHistory | null = null;

/** The history Main created at start (null before). "Clear all browser data" clears it too. */
export function getBrowserDownloadHistory(): BrowserDownloadHistory | null {
  return current;
}

export function broadcastBrowserDownloadsChanged(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(PlatformChannels.BrowserDownloadsChanged);
  }
}

export function registerBrowserDownloadsIpcHandlers(
  historyOrPromise: BrowserDownloadHistory | Promise<BrowserDownloadHistory>,
): void {
  const historyPromise = Promise.resolve(historyOrPromise);
  void historyPromise.then(
    (history) => {
      current = history;
    },
    () => undefined,
  );
  ipcMain.handle(PlatformChannels.BrowserDownloadsList, async () => (await historyPromise).list());
  ipcMain.handle(PlatformChannels.BrowserDownloadsRemove, async (_event, id: unknown) =>
    typeof id === "string" ? (await historyPromise).remove(id) : undefined,
  );
  ipcMain.handle(PlatformChannels.BrowserDownloadsClear, async () => (await historyPromise).clear());
  ipcMain.handle(PlatformChannels.BrowserDownloadsReveal, async (_event, id: unknown) => {
    const path = typeof id === "string" ? await (await historyPromise).revealablePath(id) : null;
    if (!path) return false;
    shell.showItemInFolder(path);
    return true;
  });
}
