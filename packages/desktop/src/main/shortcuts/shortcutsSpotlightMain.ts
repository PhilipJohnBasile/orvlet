// Electron glue for Shortcuts actions and the Spotlight index (specs/shortcuts-and-spotlight.md).
// Every renderer channel is behind the IPC sender gate and validated here. The Spotlight helper is
// started only while the index is on, one short run per batch.
import { dirname, join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import {
  SPOTLIGHT_ITEM_LIFETIME_DAYS,
  isShortcutUrl,
  parseShortcutUrl,
  type SpotlightState,
} from "@orvlet/shared/shortcuts-spotlight";
import { resolveDesktopSettingsFilePath } from "../desktopSettingsPath.js";
import { runtimeBackgroundAcceptance } from "../desktopRuntimeEnv.js";
import { registerBeforeClearAllData } from "../clearAllDataHooks.js";
import type { McpBridgeInstallation } from "../mcpBridge/mcpBridgeMain.js";
import { SpotlightHelperClient } from "../spotlight/spotlightHelperClient.js";
import { SpotlightIndexController } from "../spotlight/spotlightIndexController.js";
import { ShortcutActionController } from "./shortcutActions.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export function resolveSpotlightHelperPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "spotlight", "orvlet-spotlight")
    : join(app.getAppPath(), "resources", "spotlight", "orvlet-spotlight");
}

export interface ShortcutsSpotlightInstallation {
  /** True when the URL was an `orvlet://shortcuts/...` link (handled, valid or not). */
  handleUrl(url: string): boolean;
}

export function installShortcutsAndSpotlight(options: {
  logger: Logger;
  bridge: McpBridgeInstallation;
  /** Main windows front to back. */
  listMainWindows: () => BrowserWindow[];
  /** Main windows whose bridge host is ready, front to back. */
  readyWindowIds: () => number[];
  ensureWindow: () => void;
  openTask: (taskId: string) => void;
  openQuickEntry: () => boolean;
}): ShortcutsSpotlightInstallation {
  const { logger } = options;
  const v2Dir = dirname(resolveDesktopSettingsFilePath());

  // --- Spotlight ------------------------------------------------------------------------------
  const broadcast = (state: SpotlightState) => {
    for (const window of options.listMainWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(PlatformChannels.SpotlightStateChanged, state);
      }
    }
  };
  const spotlight = new SpotlightIndexController({
    settingsPath: join(v2Dir, "spotlight.json"),
    ledgerPath: join(v2Dir, "spotlight-index.json"),
    transport: new SpotlightHelperClient({
      helperPath: resolveSpotlightHelperPath(),
      lifetimeDays: SPOTLIGHT_ITEM_LIFETIME_DAYS,
      // Test and observation runs never write the user's Spotlight index.
      ...(process.env.ORVLET_SPOTLIGHT_DRY_RUN === "1" ? { args: ["--dry-run"] } : {}),
    }),
    onStateChanged: broadcast,
    logger,
  });
  const ready = spotlight.initialize().catch((error: unknown) => {
    logger.warn("[spotlight] could not start", error instanceof Error ? error.message : String(error));
  });
  registerBeforeClearAllData(async () => {
    await ready;
    await spotlight.removeEverything();
  });
  const windowOf = (sender: Electron.WebContents): BrowserWindow | null => {
    const window = BrowserWindow.fromWebContents(sender);
    return window && options.listMainWindows().some((candidate) => candidate.id === window.id) ? window : null;
  };
  const forgetOnClose = new Set<number>();

  ipcMain.handle(PlatformChannels.SpotlightGetState, async () => {
    await ready;
    return spotlight.getState();
  });
  ipcMain.handle(PlatformChannels.SpotlightConfigure, async (_event, config: unknown) => {
    await ready;
    return spotlight.configure(config);
  });
  ipcMain.on(PlatformChannels.SpotlightReportTasks, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const windowId = window.id;
    if (!forgetOnClose.has(windowId)) {
      forgetOnClose.add(windowId);
      window.once("closed", () => {
        forgetOnClose.delete(windowId);
        spotlight.forgetWindow(windowId);
      });
    }
    void ready.then(() => spotlight.report(windowId, payload));
  });

  // --- Shortcuts ------------------------------------------------------------------------------
  const frontWindow = (): BrowserWindow | null => {
    const ids = options.readyWindowIds();
    const windows = options.listMainWindows().filter((window) => !window.isDestroyed());
    return windows.find((window) => ids.includes(window.id)) ?? windows[0] ?? null;
  };
  const actions = new ShortcutActionController({
    windows: options.readyWindowIds,
    ensureWindow: options.ensureWindow,
    ask: (windowId, method, params, signal, expiresAt) => options.bridge.relay.ask(windowId, method, params, signal, "shortcut", expiresAt),
    confirmStart: (...args) => runtimeBackgroundAcceptance
      ? Promise.resolve(false)
      : options.bridge.confirmStart(...args),
    openTask: options.openTask,
    openQuickEntry: options.openQuickEntry,
    focusWindow: (windowId) => {
      const window = options.listMainWindows().find((item) => item.id === windowId && !item.isDestroyed());
      if (!window) return;
      if (!runtimeBackgroundAcceptance) {
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      }
    },
    openSearch: (query) => {
      const window = frontWindow();
      if (!window) {
        options.ensureWindow();
        return;
      }
      if (!runtimeBackgroundAcceptance) {
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      }
      window.webContents.send(PlatformChannels.ShortcutOpenSearch, { query });
    },
    notify: (message) => {
      if (runtimeBackgroundAcceptance) {
        logger.warn("[shortcuts] background request refused");
        return;
      }
      const window = frontWindow();
      const box = { type: "info" as const, buttons: ["OK"], message: "Orvlet did not run the shortcut", detail: message };
      void (window ? dialog.showMessageBox(window, box) : dialog.showMessageBox(box)).catch(() => undefined);
    },
    logger,
  });

  return {
    handleUrl(url: string): boolean {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        return false;
      }
      if (!isShortcutUrl(parsedUrl)) return false;
      const parsed = parseShortcutUrl(url);
      if (!parsed.ok) {
        logger.warn("[shortcuts] invalid shortcut link");
        if (runtimeBackgroundAcceptance) return true;
        const window = frontWindow();
        const box = { type: "info" as const, buttons: ["OK"], message: "Orvlet did not run the shortcut", detail: parsed.error };
        void (window ? dialog.showMessageBox(window, box) : dialog.showMessageBox(box)).catch(() => undefined);
        return true;
      }
      const run = () => {
        void actions.handle(parsed.action).catch((error: unknown) => {
          logger.warn("[shortcuts] action failed", error instanceof Error ? error.message : String(error));
        });
      };
      if (app.isReady()) run();
      else void app.whenReady().then(run);
      return true;
    },
  };
}
