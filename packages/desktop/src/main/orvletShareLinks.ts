import { app, ipcMain, type BrowserWindow } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { createOrvletShareLinkQueue, type OrvletShareLinkQueue } from "./orvletShareLinkQueue.js";

/**
 * `orvlet://recipe?…` and `orvlet://extension/install?…` (specs/orvlet-links.md). Main owns only the
 * queue: it validates each link, addresses it to the main window that should show it, focuses that
 * window and tells its renderer to take it. The renderer shows the confirmation sheet; nothing is
 * saved or run from here.
 */
export interface OrvletShareLinkRouter {
  receive(url: string): void;
  clearWindow(webContentsId: number): void;
  readonly queue: OrvletShareLinkQueue;
}

export function createOrvletShareLinkRouter(options: {
  resolveTargetWindow: () => BrowserWindow | null;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
}): OrvletShareLinkRouter {
  const queue = createOrvletShareLinkQueue();
  return {
    queue,
    receive(url) {
      const target = options.resolveTargetWindow();
      const liveTarget = target && !target.isDestroyed() ? target : null;
      const entry = queue.enqueue(url, liveTarget?.webContents.id);
      // Never log the link itself: a recipe link carries the whole recipe text.
      options.logger.info("[share-link] Link queued for review", {
        kind: entry.result.ok ? entry.result.link.kind : "invalid",
        windowId: liveTarget?.webContents.id ?? null,
      });
      if (!liveTarget) return;
      if (liveTarget.isMinimized()) liveTarget.restore();
      if (!liveTarget.isVisible()) liveTarget.show();
      app.show();
      liveTarget.focus();
      liveTarget.webContents.send(PlatformChannels.OrvletLinksOpened);
    },
    clearWindow(webContentsId) {
      queue.clearWindow(webContentsId);
    },
  };
}

export function registerOrvletShareLinkIpc(router: OrvletShareLinkRouter): void {
  ipcMain.handle(PlatformChannels.TakePendingOrvletLinks, (event) => router.queue.take(event.sender.id));
}
