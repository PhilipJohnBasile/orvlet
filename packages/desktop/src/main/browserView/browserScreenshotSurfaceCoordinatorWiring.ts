import { PlatformChannels } from "@orvlet/shared";
import { DesktopBrowserScreenshotActivityController } from "./browserScreenshotActivityController.js";
import { DesktopBrowserScreenshotSurfaceCoordinator } from "./browserScreenshotSurfaceCoordinator.js";

interface BrowserWindowForScreenshotSurface {
  isDestroyed(): boolean;
  webContents: {
    id: number;
    isDestroyed(): boolean;
    capturePage(rect: { x: number; y: number; width: number; height: number }): Promise<unknown>;
    send(channel: string, payload: unknown): void;
  };
}

interface GuestWebContentsForScreenshotActivity {
  id: number;
  isDestroyed(): boolean;
  readonly hostWebContents: { id: number } | null;
  capturePage(rect: { x: number; y: number; width: number; height: number }): Promise<unknown>;
}

/** Connect the screenshot surface coordinator to the owning BrowserWindow; the coordinator itself does not depend on Electron and all its objects are easy to test. */
export function createDesktopBrowserScreenshotSurfaceCoordinator(options: {
  fromId(windowId: number): BrowserWindowForScreenshotSurface | null;
  fromWebContentsId(webContentsId: number): GuestWebContentsForScreenshotActivity | null;
  log?(message: string): void;
  warn?(message: string): void;
  timeoutMs?: number;
  activityTimeoutMs?: number;
  allowTransparentWindowBootstrap?: boolean;
}): DesktopBrowserScreenshotSurfaceCoordinator {
  const activityController = new DesktopBrowserScreenshotActivityController({
    fromId: options.fromId,
    fromWebContentsId: options.fromWebContentsId,
    allowTransparentWindowBootstrap: options.allowTransparentWindowBootstrap ?? true,
    log: options.log,
  });
  return new DesktopBrowserScreenshotSurfaceCoordinator({
    timeoutMs: options.timeoutMs,
    activityTimeoutMs: options.activityTimeoutMs,
    acquireActivity: (windowId, payload) =>
      activityController.acquire({
        windowId,
        webContentsId: payload.webContentsId,
        requestId: payload.requestId,
        reason: "browser-screenshot",
      }),
    sendPrepare: (windowId, payload) => {
      const win = options.fromId(windowId);
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
        options.log?.("[browser-screenshot-surface] prepare skipped for destroyed owner window");
        return false;
      }
      try {
        win.webContents.send(PlatformChannels.BrowserViewScreenshotSurfacePrepare, payload);
        return true;
      } catch {
        // Closing an Electron window can emit errors synchronously; convert this into a controlled failure and never let it escape into the main process.
        options.log?.("[browser-screenshot-surface] prepare send failed");
        return false;
      }
    },
    sendRelease: (windowId, payload) => {
      const win = options.fromId(windowId);
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
        options.log?.("[browser-screenshot-surface] release skipped for destroyed owner window");
        return;
      }
      try {
        win.webContents.send(PlatformChannels.BrowserViewScreenshotSurfaceRelease, payload);
      } catch {
        // release operations in timeout/dispose/lease/finally cannot block the cleanup process.
        options.log?.("[browser-screenshot-surface] release send failed");
      }
    },
    log: options.log,
    warn: options.warn,
  });
}
