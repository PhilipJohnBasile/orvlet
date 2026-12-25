import { app, dialog, type BrowserWindow } from "electron";
import {
  buildCrashRecoveryDialogPlan,
  buildUnresponsiveWindowDialogPlan,
  CRASH_RECOVERY_DIALOG_OPTIONS,
  createRendererCrashRecoveryController,
  MULTI_WINDOW_CRASH_RECOVERY_DIALOG_OPTIONS,
  shouldOfferRendererCrashRecovery,
  type CrashRecoveryDialogAction,
  type CrashRecoveryDialogPlan,
  type CrashRecoveryLogger,
  type CrashRecoveryWindowLike,
  type RendererCrashRecoveryController,
  type RendererCrashRecoveryRuntime,
} from "./desktopCrashRecovery.js";
import { homedir } from "node:os";
import {
  createMainProcessErrorHandler,
  installMainProcessErrorHandlers,
  confirmStalledRestart,
  restartAfterMainError,
  type MainProcessErrorHandler,
} from "./desktopMainProcessErrors.js";
import { flushMainLogSync, getLogDir } from "./logger.js";

const mainRendererCrashRecovery = createRendererCrashRecoveryController({
  relaunch: () => app.relaunch(),
  exit: (exitCode) => app.exit(exitCode),
  showMessageBox: async (win, options, signal) => {
    const choice = await dialog.showMessageBox(win as BrowserWindow, {
      ...options,
      buttons: [...options.buttons],
      ...(signal ? { signal } : {}),
    });
    // Even an immediate answer must leave render-process-gone before reload. Re-entering
    // Chromium during teardown can register an observer twice and crash Main.
    await new Promise<void>((resolve) => setImmediate(resolve));
    return choice;
  },
  flushLogs: flushMainLogSync,
});

export {
  buildCrashRecoveryDialogPlan,
  buildUnresponsiveWindowDialogPlan,
  CRASH_RECOVERY_DIALOG_OPTIONS,
  createRendererCrashRecoveryController,
  MULTI_WINDOW_CRASH_RECOVERY_DIALOG_OPTIONS,
  shouldOfferRendererCrashRecovery,
  type CrashRecoveryDialogAction,
  type CrashRecoveryDialogPlan,
  type CrashRecoveryLogger,
  type CrashRecoveryWindowLike,
  type RendererCrashRecoveryController,
  type RendererCrashRecoveryRuntime,
};

export function restartAppAfterCrash(logger: CrashRecoveryLogger): void {
  mainRendererCrashRecovery.restartAppAfterCrash(logger);
}

export function showRendererCrashDialog(options: {
  window: BrowserWindow;
  isQuitting: () => boolean;
  hasHealthySiblingMainWindow?: () => boolean;
  logger: CrashRecoveryLogger;
}): Promise<void> {
  return mainRendererCrashRecovery.showRendererCrashDialog(options);
}

/**
 * Attaches renderer-crash recovery exclusively to a main business window (never auxiliary windows
 * or embedded webview guests). Filters normal exits, zero-exit-code kills, destroyed windows, and
 * shutdown-in-progress, deduplicating to a single native English recovery prompt that promotes
 * Reload Window when healthy sibling main windows remain open. The same windows get the hung-window
 * prompt (Wait, Reload Window, Restart Orvlet) after a short grace period, closed again on
 * `responsive`, never shown while quitting or while the crash prompt is open.
 */
export function attachMainWindowCrashRecovery(options: {
  window: BrowserWindow;
  isQuitting: () => boolean;
  hasHealthySiblingMainWindow?: () => boolean;
  logger: CrashRecoveryLogger;
}): void {
  options.window.webContents.on("render-process-gone", (_event, details) => {
    void mainRendererCrashRecovery.handleRenderProcessGone({
      window: options.window,
      details,
      isMainWindow: true,
      isQuitting: options.isQuitting,
      hasHealthySiblingMainWindow: options.hasHealthySiblingMainWindow,
      logger: options.logger,
    });
  });
  options.window.webContents.on("unresponsive", () => {
    mainRendererCrashRecovery.handleUnresponsive({
      window: options.window,
      isMainWindow: true,
      isQuitting: options.isQuitting,
      logger: options.logger,
    });
  });
  options.window.webContents.on("responsive", () => {
    mainRendererCrashRecovery.handleResponsive(options.window, options.logger);
  });
  options.window.once("closed", () => {
    mainRendererCrashRecovery.handleResponsive(options.window);
  });
}

/**
 * Installs Main's `uncaughtException` / `unhandledRejection` handling (specs/standalone-desktop.md,
 * "Main process errors"): local scrubbed record, synchronous log flush, one application-modal prompt
 * with Restart Orvlet (normal quit, with an explicit choice if stalled) and Keep Running.
 */
export function installMainProcessErrorHandling(options: {
  logger: CrashRecoveryLogger;
  isQuitting: () => boolean;
  confirmRestart: () => boolean;
  prepareRestart: () => Promise<void>;
  listMainWindows: () => BrowserWindow[];
}): MainProcessErrorHandler {
  const handler = createMainProcessErrorHandler({
    logger: options.logger,
    flushLogsSync: flushMainLogSync,
    isReady: () => app.isReady(),
    isQuitting: options.isQuitting,
    showMessageBox: (prompt) => dialog.showMessageBox({ ...prompt, buttons: [...prompt.buttons] }),
    showErrorBox: (title, content) => dialog.showErrorBox(title, content),
    restart: async () => {
      if (!options.confirmRestart()) return false;
      await restartAfterMainError({
        prepareQuit: options.prepareRestart,
        confirmForce: (signal) =>
          confirmStalledRestart(options.listMainWindows(), signal, (parent, prompt) =>
            dialog.showMessageBox(parent, prompt),
          ),
        relaunch: (force) => {
          if (force) {
            try {
              flushMainLogSync();
            } catch {
              // A failed flush cannot prevent a user-confirmed restart.
            }
          }
          app.relaunch();
          if (force) app.exit(0);
          else app.quit();
        },
      });
      return true;
    },
    logDirectory: getLogDir,
    homeDirectory: homedir(),
  });
  installMainProcessErrorHandlers(process, handler);
  return handler;
}
