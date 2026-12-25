import { readOrvletStdioTapDevState, setOrvletStdioTapDevEnabled } from "@orvlet/services/node";
import {
  DesktopCommandIds,
  PlatformChannels,
  type AppSettings,
  type DesktopCommandId,
  type Locale,
} from "@orvlet/shared";
import type { MessageBoxOptions } from "electron";
import { app, BrowserWindow, dialog, shell } from "electron";
import { showAboutDialog } from "./about.js";
import { runBeforeClearAllDataHooks } from "./clearAllDataHooks.js";
import { restartAppAfterCrash } from "./desktopCrashCapture.js";
import { syncWindowControlsOverlayForZoomLevel } from "./desktopWindowButtonPosition.js";
import {
  DEFAULT_DESKTOP_WINDOW_HEIGHT,
  DEFAULT_DESKTOP_WINDOW_WIDTH,
} from "./desktopWindowSize.js";
import {
  clampDesktopZoomLevel,
  resolveDesktopZoomFactorForLevel,
  resolveDesktopZoomLevelFromFactor,
} from "./desktopZoom.js";
import { exportLogs } from "./exportLogs.js";
import { flushMainLogSync } from "./logger.js";
import { relaunchDesktopSafeMode } from "./desktopSafeMode.js";
import {
  clearCacheAndRestart,
  generateDiagnosticReport,
  showLogsFolder,
  toggleGpuAcceleration,
} from "./desktopTroubleshooting.js";
import { openResourceManager } from "./resourceManagerWindow.js";
import {
  getMainCommandWindow,
  isFloatingPreviewWindow,
  pickSenderlessCommandWindow,
} from "./desktopMainWindowFocus.js";
import { requestStorageCleanupReview } from "./resourceManagerStorage.js";

export const HELP_TOGGLE_DEV_TOOLS_MENU_ID = "help.toggle-dev-tools";
export const HELP_TOGGLE_ORVLET_STDIO_TAP_MENU_ID = "help.toggle-orvlet-stdio-tap";

function resolveTargetWindow(command: DesktopCommandId, senderWindow?: BrowserWindow | null) {
  if (senderWindow && !senderWindow.isDestroyed()) {
    return senderWindow;
  }

  // The floating browser preview is never a command target, except for closing it
  // (specs/browser-picture-in-picture.md, Lifecycle 8).
  return pickSenderlessCommandWindow({
    focused: BrowserWindow.getFocusedWindow(),
    closesFocusedWindow:
      command === DesktopCommandIds.CloseActiveContext || command === DesktopCommandIds.CloseWindow,
    mainCommandWindow: getMainCommandWindow,
    allWindows: () => BrowserWindow.getAllWindows(),
  });
}
function updateDesktopZoomLevel(
  targetWindow: BrowserWindow | null | undefined,
  action: "reset" | "in" | "out",
) {
  if (!targetWindow || targetWindow.isDestroyed()) {
    return;
  }

  const currentLevel = resolveDesktopZoomLevelFromFactor(targetWindow.webContents.getZoomFactor());
  const nextLevel =
    action === "reset" ? 0 : clampDesktopZoomLevel(currentLevel + (action === "in" ? 1 : -1));

  // System shortcuts must remain available, but zoom-in/zoom-out must be limited so the interface does not become uncontrollable.
  // Electron's actual zoomLevel ratio is 1.2^level; zoomFactor is changed here to ensure each step is uniformly 1.1.
  targetWindow.webContents.setZoomFactor(resolveDesktopZoomFactorForLevel(nextLevel));
  syncWindowControlsOverlayForZoomLevel(targetWindow, nextLevel);
  targetWindow.webContents.send(PlatformChannels.DesktopZoomLevelChanged, { zoomLevel: nextLevel });
  return nextLevel;
}

function showMessageBoxWithOptionalParent(
  parentWindow: BrowserWindow | null | undefined,
  options: MessageBoxOptions,
) {
  return parentWindow
    ? dialog.showMessageBox(parentWindow, options)
    : dialog.showMessageBox(options);
}
/** Shows a data folder with the home directory abbreviated as `~`, the way Finder paths are usually quoted. */
export function formatClearAllDataPath(dataDir: string, homeDir: string): string {
  return homeDir && (dataDir === homeDir || dataDir.startsWith(`${homeDir}/`))
    ? `~${dataDir.slice(homeDir.length)}`
    : dataDir;
}

/** Copy of the Clear All Data confirmation; kept pure so it can be tested without Electron. */
export function buildClearAllDataConfirmation(displayPath: string) {
  return {
    type: "warning" as const,
    buttons: ["Cancel", "Delete All Data"],
    defaultId: 0,
    cancelId: 0,
    title: "Delete All Orvlet Data",
    message: "Delete all Orvlet data?",
    detail: `This removes all tasks, providers and API keys, and settings in ${displayPath}, and clears the app's browser storage. This can't be undone. Orvlet restarts afterwards.`,
  };
}

async function clearAllDataAndRelaunch(options: {
  credentialsDir: string;
  parentWindow?: BrowserWindow | null;
  logger: {
    info: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
}) {
  const { response } = await showMessageBoxWithOptionalParent(
    options.parentWindow,
    buildClearAllDataConfirmation(formatClearAllDataPath(options.credentialsDir, app.getPath("home"))),
  );
  if (response !== 1) {
    return;
  }

  // State outside the data folder that its files describe (Spotlight items) goes first.
  await runBeforeClearAllDataHooks(options.logger);
  const { rm } = await import("node:fs/promises");
  try {
    await rm(options.credentialsDir, { recursive: true, force: true });
    options.logger.info("[clear-all-data] deleted the data folder");
  } catch (error) {
    options.logger.error("[clear-all-data] failed to delete the data folder:", error);
  }

  for (const win of BrowserWindow.getAllWindows()) {
    try {
      await win.webContents.executeJavaScript("localStorage.clear()");
    } catch {
      // The window may have been destroyed; ignore it.
    }
  }

  try {
    const session = BrowserWindow.getAllWindows()[0]?.webContents.session;
    if (session) {
      await session.clearStorageData();
      options.logger.info("[clear-all-data] cleared session storage data");
    }
  } catch (error) {
    options.logger.error("[clear-all-data] failed to clear session data:", error);
  }

  app.relaunch();
  flushMainLogSync();
  app.exit(0);
}

/** Explicit user action only. Logs stay local unless the user attaches them. */
async function openFeedback(): Promise<void> {
  await shell.openExternal("https://github.com/PhilipJohnBasile/orvlet/issues");
}

async function persistDesktopZoomLevel(options: {
  zoomLevel: number;
  logger: { warn: (...args: unknown[]) => void };
  settingService: { update(patch: Pick<AppSettings, "desktopZoomLevel">): Promise<void> };
}) {
  try {
    // The desktop scratch command was only changed at present BrowserWindow, There is no reset source after reboot.
    // Here, after the command is successful, write the file after the folder setting.json, Give the quick key, View Menu and sidebar menus share the same persistence fact source.
    await options.settingService.update({ desktopZoomLevel: options.zoomLevel });
  } catch (error) {
    options.logger.warn("[desktop-zoom] persist zoom level failed:", error);
  }
}

function toggleOrvletStdioTapDevProxy(options: {
  logger: { info: (...args: unknown[]) => void };
  updateOrvletStdioTapDevMenuState: () => void;
}) {
  const current = readOrvletStdioTapDevState();
  const next = setOrvletStdioTapDevEnabled(!current.enabled);
  options.updateOrvletStdioTapDevMenuState();
  options.logger.info("[stdio-tap] dev proxy toggled", {
    enabled: next.enabled,
    visible: next.visible,
    logDir: next.logDir,
  });
}




export async function executeDesktopCommand(options: {
  command: DesktopCommandId;
  senderWindow?: BrowserWindow | null;
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
  updateOrvletStdioTapDevMenuState: () => void;
  onDesktopZoomChanged?: (zoomLevel: number) => Promise<void> | void;
  onGpuAccelerationPreferenceChangeStarted?: () => void;
  onRelaunchApp: () => Promise<void>;
  settingService: {
    get(): Promise<
      Pick<AppSettings, "desktopZoomLevel" | "desktopChromiumHardwareAccelerationEnabled" | "offlineMode">
    >;
    update(
      patch: Partial<
        Pick<AppSettings, "desktopZoomLevel" | "desktopChromiumHardwareAccelerationEnabled" | "offlineMode">
      >,
    ): Promise<void>;
  };
  credentialsDir: string;
  currentApplicationLocale: Locale;
}) {
  const targetWindow = resolveTargetWindow(options.command, options.senderWindow);
  options.logger.info(
    `[desktop-command] execute ${options.command} windowId=${targetWindow?.id ?? "<none>"}`,
  );

  switch (options.command) {
    case DesktopCommandIds.NewTask:
      targetWindow?.webContents.send(PlatformChannels.NewTask);
      return;
    case DesktopCommandIds.OpenWorkspace:
      targetWindow?.webContents.send(PlatformChannels.OpenWorkspace);
      return;
    case DesktopCommandIds.CloseActiveContext:
      // The floating preview has no renderer to ask: Command-W closes the preview itself.
      if (targetWindow && isFloatingPreviewWindow(targetWindow)) {
        targetWindow.close();
        return;
      }
      targetWindow?.webContents.send(PlatformChannels.CloseActiveContextRequest);
      return;
    case DesktopCommandIds.CloseWindow:
      targetWindow?.close();
      return;
    case DesktopCommandIds.MinimizeWindow:
      targetWindow?.minimize();
      return;
    case DesktopCommandIds.ToggleMaximizeWindow:
      if (targetWindow?.isMaximized()) {
        targetWindow.unmaximize();
      } else {
        targetWindow?.maximize();
      }
      return;
    case DesktopCommandIds.ToggleFullScreen:
      if (targetWindow) {
        targetWindow.setFullScreen(!targetWindow.isFullScreen());
      }
      return;
    case DesktopCommandIds.ResetWindowSize:
      if (targetWindow) {
        if (targetWindow.isFullScreen()) targetWindow.setFullScreen(false);
        if (targetWindow.isMaximized()) targetWindow.unmaximize();
        targetWindow.setSize(DEFAULT_DESKTOP_WINDOW_WIDTH, DEFAULT_DESKTOP_WINDOW_HEIGHT, true);
      }
      return;
    case DesktopCommandIds.ResetZoom:
      {
        const nextZoomLevel = updateDesktopZoomLevel(targetWindow, "reset");
        if (nextZoomLevel !== undefined) {
          await persistDesktopZoomLevel({
            zoomLevel: nextZoomLevel,
            logger: options.logger,
            settingService: options.settingService,
          });
          await options.onDesktopZoomChanged?.(nextZoomLevel);
        }
      }
      return;
    case DesktopCommandIds.ZoomIn:
      {
        const nextZoomLevel = updateDesktopZoomLevel(targetWindow, "in");
        if (nextZoomLevel !== undefined) {
          await persistDesktopZoomLevel({
            zoomLevel: nextZoomLevel,
            logger: options.logger,
            settingService: options.settingService,
          });
          await options.onDesktopZoomChanged?.(nextZoomLevel);
        }
      }
      return;
    case DesktopCommandIds.ZoomOut:
      {
        const nextZoomLevel = updateDesktopZoomLevel(targetWindow, "out");
        if (nextZoomLevel !== undefined) {
          await persistDesktopZoomLevel({
            zoomLevel: nextZoomLevel,
            logger: options.logger,
            settingService: options.settingService,
          });
          await options.onDesktopZoomChanged?.(nextZoomLevel);
        }
      }
      return;
    case DesktopCommandIds.ShowAbout:
      await showAboutDialog(targetWindow ?? undefined, options.currentApplicationLocale);
      return;
    case DesktopCommandIds.OpenChangelog:
      // Help → What's New opens Settings → What's new with the bundled notes (specs/whats-new.md);
      // nothing is fetched. The page links to the online releases only on an explicit click.
      if (targetWindow && !targetWindow.isDestroyed()) {
        if (targetWindow.isMinimized()) targetWindow.restore();
        targetWindow.show();
        targetWindow.focus();
        targetWindow.webContents.send(PlatformChannels.OpenSettingsSection, "whatsNew");
      }
      return;
    case DesktopCommandIds.RelaunchApp:
      await options.onRelaunchApp();
      return;
    case DesktopCommandIds.RestartAfterCrash:
      restartAppAfterCrash(options.logger);
      return;
    case DesktopCommandIds.OpenFeedback:
      // Help ▸ Feedback… opens the prefilled-issue dialog in the window (specs/issue-feedback.md);
      // without a window the issues page opens directly. Nothing is uploaded either way.
      if (targetWindow && !targetWindow.isDestroyed()) {
        targetWindow.webContents.send(PlatformChannels.OpenFeedbackDialog);
        return;
      }
      await openFeedback();
      return;
    case DesktopCommandIds.ExportLogs:
      await exportLogs();
      return;
    case DesktopCommandIds.ToggleDevTools:
      targetWindow?.webContents.toggleDevTools();
      return;
    case DesktopCommandIds.OpenResourceManager:
      openResourceManager();
      return;
    case DesktopCommandIds.OpenStorageCleanup:
      requestStorageCleanupReview();
      openResourceManager();
      return;
    case DesktopCommandIds.ToggleOrvletStdioTapDevProxy:
      toggleOrvletStdioTapDevProxy({
        logger: options.logger,
        updateOrvletStdioTapDevMenuState: options.updateOrvletStdioTapDevMenuState,
      });
      return;
    case DesktopCommandIds.ShowLogsFolder:
      await showLogsFolder(options.logger, targetWindow);
      return;
    case DesktopCommandIds.GenerateDiagnosticReport: {
      const settings = await options.settingService.get();
      await generateDiagnosticReport({
        logger: options.logger,
        parent: targetWindow,
        hardwareAccelerationEnabled: settings.desktopChromiumHardwareAccelerationEnabled ?? true,
      });
      return;
    }
    case DesktopCommandIds.ToggleOfflineMode: {
      // specs/offline-mode.md: the settings file is the only switch; every process follows it.
      const settings = await options.settingService.get();
      await options.settingService.update({ offlineMode: settings.offlineMode !== true });
      return;
    }
    case DesktopCommandIds.ToggleGpuAcceleration: {
      const settings = await options.settingService.get();
      await toggleGpuAcceleration({
        parent: targetWindow,
        currentlyEnabled: settings.desktopChromiumHardwareAccelerationEnabled ?? true,
        persist: (enabled) => {
          options.onGpuAccelerationPreferenceChangeStarted?.();
          return options.settingService.update({ desktopChromiumHardwareAccelerationEnabled: enabled });
        },
        relaunch: options.onRelaunchApp,
        logger: options.logger,
      });
      return;
    }
    case DesktopCommandIds.RestartInSafeMode:
      flushMainLogSync();
      relaunchDesktopSafeMode(true, app);
      return;
    case DesktopCommandIds.RestartNormally:
      flushMainLogSync();
      relaunchDesktopSafeMode(false, app);
      return;
    case DesktopCommandIds.ClearCacheAndRestart:
      await clearCacheAndRestart({
        parent: targetWindow,
        relaunch: options.onRelaunchApp,
        logger: options.logger,
      });
      return;
    case DesktopCommandIds.ClearAllData:
      await clearAllDataAndRelaunch({
        credentialsDir: options.credentialsDir,
        parentWindow: targetWindow,
        logger: options.logger,
      });
      return;
  }
}
