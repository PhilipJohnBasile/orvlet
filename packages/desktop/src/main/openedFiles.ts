import { BrowserWindow, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { createOpenedFilesQueue, filterExistingFiles, type OpenedFilesQueue } from "./openedFilesQueue.js";

/**
 * Files opened with Orvlet from Finder (Open With, a drop on the Dock icon) or another app
 * (specs/dock-file-drop.md). Main queues the paths and tells one main window; its renderer takes
 * them, starts a new task and attaches them to the draft. Nothing is sent until the user sends it.
 */

export { classifyOpenedPath, isOpenedFileCandidate, statOpenedPathKind } from "./openedFilesQueue.js";

export function createOpenedFiles(resolveWindow: () => BrowserWindow | null): OpenedFilesQueue {
  return createOpenedFilesQueue(() => {
    const target = resolveWindow();
    if (!target || target.isDestroyed()) return;
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
    target.webContents.send(PlatformChannels.OpenedFilesAvailable);
  });
}

export function registerOpenedFilesIpc(
  queue: OpenedFilesQueue,
  isMainWindow: (webContentsId: number) => boolean,
): void {
  ipcMain.handle(PlatformChannels.TakeOpenedFiles, async (event) => {
    if (!isMainWindow(event.sender.id)) return [];
    return filterExistingFiles(queue.take());
  });
}
