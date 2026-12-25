// IPC for the built-in browser's browsing history (specs/browser-pane-refresh-2026-10.md, row 1800).
import { BrowserWindow, ipcMain } from "electron";
import { isBrowserHistoryRange, PlatformChannels } from "@orvlet/shared";
import { acceptReportedVisit, type BrowserHistoryStore } from "./browserHistoryStore.js";

let current: BrowserHistoryStore | null = null;

/** The store Main created at start (null before). "Clear all browser data" clears it too. */
export function getBrowserHistoryStore(): BrowserHistoryStore | null {
  return current;
}

export function broadcastBrowserHistoryChanged(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(PlatformChannels.BrowserHistoryChanged);
  }
}

export function registerBrowserHistoryIpcHandlers(
  storeOrPromise: BrowserHistoryStore | Promise<BrowserHistoryStore>,
  hooks: { onVisit?: (visit: { url: string; title?: string }) => void } = {},
): void {
  const storePromise = Promise.resolve(storeOrPromise);
  void storePromise.then(
    (store) => {
      current = store;
    },
    () => undefined,
  );
  ipcMain.handle(PlatformChannels.BrowserHistoryList, async () => (await storePromise).list());
  ipcMain.handle(PlatformChannels.BrowserHistoryRecord, async (_event, visit: unknown) => {
    acceptReportedVisit(await storePromise, visit, hooks.onVisit);
  });
  ipcMain.handle(PlatformChannels.BrowserHistorySetTitle, async (_event, input: unknown) => {
    if (typeof input !== "object" || input === null) return;
    const { url, title } = input as { url?: unknown; title?: unknown };
    if (typeof url === "string" && typeof title === "string") {
      (await storePromise).setTitle({ url, title });
    }
  });
  ipcMain.handle(PlatformChannels.BrowserHistoryRemove, async (_event, url: unknown) => {
    if (typeof url === "string") (await storePromise).remove(url);
  });
  ipcMain.handle(PlatformChannels.BrowserHistoryClearRange, async (_event, range: unknown) => {
    if (isBrowserHistoryRange(range)) (await storePromise).clearRange(range);
  });
}
