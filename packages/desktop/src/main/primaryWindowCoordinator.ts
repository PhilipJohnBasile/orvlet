import type { StartupWindowBootstrap } from "./startupWorkspace.js";

export interface WindowLike {
  destroy?(): void;
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized?(): boolean;
  isRendererCrashed?(): boolean;
  webContents?: {
    isCrashed?: () => boolean;
  };
  restore?(): void;
  show(): void;
  focus?(): void;
}

interface PrimaryWindowCoordinatorDeps {
  backgroundAcceptance?: boolean;
  listWindows(): WindowLike[];
  resolveStartupWindowBootstrap(): Promise<StartupWindowBootstrap>;
  createWindow(startupBootstrap: StartupWindowBootstrap): void;
  logger: {
    info(message: string): void;
  };
}

/** The existing main-window reveal path, suppressed only by explicit acceptance mode. */
export function revealMainWindow(window: WindowLike, backgroundAcceptance = false): boolean {
  if (backgroundAcceptance || window.isDestroyed() || window.isVisible()) return false;
  window.show();
  return true;
}

/** Activate an existing main window without creating another owner or changing request routing. */
export function activateMainWindow(
  window: WindowLike,
  backgroundAcceptance = false,
  showApplication?: () => void,
): void {
  if (backgroundAcceptance || window.isDestroyed()) return;
  if (window.isMinimized?.()) window.restore?.();
  revealMainWindow(window);
  showApplication?.();
  window.focus?.();
}

export function createPrimaryWindowCoordinator(deps: PrimaryWindowCoordinatorDeps) {
  let pendingEnsurePromise: Promise<void> | null = null;

  function isRendererCrashed(window: WindowLike): boolean {
    return Boolean(window.isRendererCrashed?.() || window.webContents?.isCrashed?.());
  }

  function revealExistingWindow(): boolean {
    for (const existingWindow of deps.listWindows()) {
      if (existingWindow.isDestroyed()) {
        continue;
      }

      if (isRendererCrashed(existingWindow)) {
        // renderer native crash after BrowserWindow It may continue to survive; it will continue to recover macOS When activated, it only shows a white screen shell.
        existingWindow.destroy?.();
        deps.logger.info("[primary-window] discarded crashed renderer window");
        continue;
      }

      activateMainWindow(existingWindow, deps.backgroundAcceptance);
      return true;
    }

    return false;
  }

  async function ensurePrimaryWindow(reason: string) {
    if (revealExistingWindow()) {
      deps.logger.info(`[primary-window] reused existing window (${reason})`);
      return;
    }

    if (pendingEnsurePromise) {
      deps.logger.info(`[primary-window] window creation already pending (${reason})`);
      return pendingEnsurePromise;
    }

    // macOS When the cold starts, app.activate It is possible that the start-up phase will disappear and arrive.
    // if ready and activate Each of them resolveStartupWindowBootstrap Directly after createWindow,
    // The latest version of the first launch can be combined with creating two main windows. here with single flight promise to be created one.
    deps.logger.info(`[primary-window] creating main window (${reason})`);
    pendingEnsurePromise = deps
      .resolveStartupWindowBootstrap()
      .then((startupBootstrap) => {
        if (revealExistingWindow()) {
          deps.logger.info(`[primary-window] window became available before create (${reason})`);
          return;
        }

        deps.createWindow(startupBootstrap);
      })
      .finally(() => {
        pendingEnsurePromise = null;
      });

    return pendingEnsurePromise;
  }

  return {
    ensurePrimaryWindow,
  };
}
