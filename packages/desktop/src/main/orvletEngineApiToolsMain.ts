// Electron glue for MCP tools through the Orvlet Engine API (specs/engine-api-mcp-tools.md): the
// per-window channels, the claim a window must hold before running an approved call, and the
// notification that asks the user. Every renderer message is validated here and only a main
// window's main frame reaches these channels.
import { BrowserWindow, Notification, app, ipcMain } from "electron";
import { PlatformChannels, formatZodError } from "@orvlet/shared";
import { apiToolWindowResponseSchema, orvletEngineApiToolsEventSchema } from "@orvlet/shared/engine-api-tools";
import type { OrvletEngineSupervisor } from "./orvletEngine.js";
import type { OrvletEngineApiKeys } from "./orvletEngineApiKeys.js";
import { OrvletEngineApiTools, dropInvalidApiToolExtras } from "./orvletEngineApiTools.js";
import { onceWindowDocumentReplaced } from "./windowDocumentReplaced.js";
import { engineRequestNotificationForLock } from "./desktopAppLockSurfaces.js";

type Logger = { info(message: string): void; warn(message: string): void };

export function installOrvletEngineApiTools(options: {
  logger: Logger;
  engine: OrvletEngineSupervisor;
  keys: OrvletEngineApiKeys;
  listMainWindows: () => BrowserWindow[];
  /** The app lock's state: the notification names no key, tool or server while locked. */
  isAppLocked?: () => boolean;
}): OrvletEngineApiTools {
  const readyWindows = new Set<number>();
  /** Window ids, most recently focused first. */
  const focusOrder: number[] = [];
  const tracked = new Set<number>();
  const noteFocus = (window: BrowserWindow) => {
    const windowId = window.id;
    const index = focusOrder.indexOf(windowId);
    if (index >= 0) focusOrder.splice(index, 1);
    focusOrder.unshift(windowId);
    // Any focused window (ready or not) leaves the order when it closes.
    if (!tracked.has(windowId)) {
      tracked.add(windowId);
      window.once("closed", () => {
        tracked.delete(windowId);
        const at = focusOrder.indexOf(windowId);
        if (at >= 0) focusOrder.splice(at, 1);
      });
    }
  };
  app.on("browser-window-focus", (_event, window) => noteFocus(window));
  const retained = new Set<Notification>();
  const mainWindow = (windowId: number): BrowserWindow | null => {
    const window = options.listMainWindows().find((candidate) => candidate.id === windowId);
    return window && !window.isDestroyed() && !window.webContents.isDestroyed() ? window : null;
  };
  const windowOf = (sender: Electron.WebContents): BrowserWindow | null => {
    const window = BrowserWindow.fromWebContents(sender);
    return window ? mainWindow(window.id) : null;
  };

  const tools = new OrvletEngineApiTools({
    keys: options.keys,
    windows: {
      // The focused window first, then the most recently focused, then the rest.
      order: () => {
        const ready = options
          .listMainWindows()
          .filter((window) => !window.isDestroyed() && readyWindows.has(window.id))
          .map((window) => window.id);
        const focused = BrowserWindow.getFocusedWindow()?.id;
        const rank = (id: number) => (id === focused ? -1 : focusOrder.includes(id) ? focusOrder.indexOf(id) : focusOrder.length);
        return [...ready].sort((left, right) => rank(left) - rank(right));
      },
      send: (windowId, request) => {
        const window = mainWindow(windowId);
        if (!window) return false;
        window.webContents.send(PlatformChannels.ApiToolRequest, request);
        return true;
      },
      cancel: (windowId, requestId) => mainWindow(windowId)?.webContents.send(PlatformChannels.ApiToolCancel, { requestId }),
    },
    reply: async (result) => {
      await options.engine.apiToolsResult(result);
    },
    notify: (keyName, server, tool, windowId) => {
      if (!Notification.isSupported()) return;
      const content = engineRequestNotificationForLock(
        {
          title: `“${keyName}” wants to use a tool`,
          body: `Use “${tool}” from ${server}? It is waiting in Orvlet.`,
        },
        options.isAppLocked?.() === true,
      );
      const notification = new Notification({ ...content, silent: false });
      retained.add(notification);
      notification.once("click", () => {
        retained.delete(notification);
        const window = mainWindow(windowId);
        if (!window) return;
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      });
      notification.once("close", () => retained.delete(notification));
      notification.show();
    },
    logger: options.logger,
  });

  options.engine.onApiTools((raw) => {
    const parsed = orvletEngineApiToolsEventSchema.shape.apiTools.safeParse(raw);
    if (!parsed.success) {
      options.logger.warn(`[orvlet-engine] ignored an apiTools event: ${formatZodError(parsed.error)}`);
      return;
    }
    void tools.handle(parsed.data);
  });
  // A restarted or stopped engine no longer waits for anything it asked before.
  options.engine.onRunning(() => tools.reset());
  options.engine.onStateChange((state) => {
    if (state.process !== "running" && state.process !== "starting") tools.reset();
  });

  ipcMain.on(PlatformChannels.ApiToolHostReady, (event) => {
    const window = windowOf(event.sender);
    if (!window || readyWindows.has(window.id)) return;
    readyWindows.add(window.id);
    const windowId = window.id;
    onceWindowDocumentReplaced(window.webContents, () => {
      readyWindows.delete(windowId);
      tools.forgetWindow(windowId);
    });
    window.once("closed", () => {
      readyWindows.delete(windowId);
      tools.forgetWindow(windowId);
    });
  });
  ipcMain.on(PlatformChannels.ApiToolResponse, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = apiToolWindowResponseSchema.safeParse(dropInvalidApiToolExtras(payload));
    if (!parsed.success) {
      options.logger.warn(`[orvlet-engine] invalid API tool answer: ${formatZodError(parsed.error)}`);
      return;
    }
    tools.resolve(window.id, parsed.data);
  });
  ipcMain.on(PlatformChannels.ApiToolUnclaim, (event, requestId: unknown) => {
    const window = windowOf(event.sender);
    if (window && typeof requestId === "string") tools.unclaim(window.id, requestId);
  });
  ipcMain.handle(PlatformChannels.ApiToolClaim, (event, requestId: unknown) => {
    const window = windowOf(event.sender);
    return Boolean(window && typeof requestId === "string" && tools.claim(window.id, requestId));
  });
  return tools;
}
