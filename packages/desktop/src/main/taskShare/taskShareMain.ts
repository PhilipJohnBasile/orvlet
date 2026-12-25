// Electron glue for read-only task links (specs/task-share-read-only-link-row3152.md): the IPC
// channels, the loopback listeners and their lifecycle. Every renderer message is validated here;
// the controller is the one owner of enabled links.
import { app, BrowserWindow, ipcMain } from "electron";
import {
  formatZodError,
  PlatformChannels,
  taskShareReadResultSchema,
  type TaskShareState,
} from "@orvlet/shared";
import { TaskShareController } from "./taskShareController.js";
import { TaskShareRelay } from "./taskShareRelay.js";
import { startTaskShareListener } from "./taskShareServer.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export function installTaskShare(options: {
  logger: Logger;
  /** The main application windows, front to back. */
  listMainWindows: () => BrowserWindow[];
}): { shutdown(): Promise<void> } {
  const { logger } = options;
  const mainWindow = (windowId: number): BrowserWindow | null => {
    const window = options.listMainWindows().find((candidate) => candidate.id === windowId);
    return window && !window.isDestroyed() && !window.webContents.isDestroyed() ? window : null;
  };
  const windowOf = (sender: Electron.WebContents): BrowserWindow | null => {
    const window = BrowserWindow.fromWebContents(sender);
    return window ? mainWindow(window.id) : null;
  };

  const relay = new TaskShareRelay({
    send: (windowId, request) => {
      const window = mainWindow(windowId);
      if (!window) return false;
      window.webContents.send(PlatformChannels.TaskShareReadRequest, request);
      return true;
    },
  });
  const broadcast = (state: TaskShareState) => {
    for (const window of options.listMainWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(PlatformChannels.TaskShareStateChanged, state);
      }
    }
  };
  const controller = new TaskShareController({
    relay,
    now: Date.now,
    startListener: (listenerOptions) => startTaskShareListener(listenerOptions),
    logger,
    onStateChanged: broadcast,
  });

  ipcMain.handle(PlatformChannels.TaskShareGetState, (event) => {
    if (!windowOf(event.sender)) throw new Error("The task window is gone.");
    return controller.state();
  });
  ipcMain.handle(PlatformChannels.TaskShareCreate, async (event, input: unknown) => {
    const window = windowOf(event.sender);
    if (!window) throw new Error("The task window is gone.");
    return controller.create(input, window.id);
  });
  ipcMain.handle(PlatformChannels.TaskShareRevoke, async (event, shareId: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return controller.state();
    return controller.revoke(shareId, window.id);
  });
  ipcMain.on(PlatformChannels.TaskShareReadResult, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = taskShareReadResultSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[task-share] invalid read answer:", formatZodError(parsed.error));
      return;
    }
    relay.resolve(window.id, parsed.data);
  });

  const onWindowCreated = (_event: unknown, window: BrowserWindow) => {
    const windowId = window.id;
    window.once("closed", () => {
      relay.forgetWindow(windowId);
      void controller
        .forgetWindow(windowId)
        .catch((error: unknown) => logger.warn("[task-share] window cleanup failed", error));
    });
  };
  // A link ends when the window that created it closes (specs/task-share-read-only-link-row3152.md).
  for (const window of options.listMainWindows()) onWindowCreated(undefined, window);
  // `app` emits this for windows created after installation; the installer runs early in Main.
  app.on("browser-window-created", onWindowCreated);

  return {
    shutdown: async () => {
      app.off("browser-window-created", onWindowCreated);
      await controller.shutdown();
    },
  };
}
