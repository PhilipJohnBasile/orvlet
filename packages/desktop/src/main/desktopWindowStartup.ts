import type { BrowserWindow } from "electron";
import { revealDesktopWindow } from "./desktopWindowChrome.js";

const DEFAULT_RUNTIME_PROCESS_ENV_WAIT_TIMEOUT_MS = 4_500;
/** Upper bound for keeping a new main window hidden while its renderer paints the first frame. */
export const STARTUP_REVEAL_FALLBACK_MS = 1_500;

type StartupLogger = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
};

/**
 * Startup (specs/standalone-desktop.md, "Startup"): a main window is created hidden and revealed on its first
 * painted frame, which is the renderer's app shell. A fallback reveal keeps a slow or failed renderer visible.
 */
export function attachStartupWindowReveal(
  win: BrowserWindow,
  label: string,
  logger: StartupLogger,
  fallbackMs: number = STARTUP_REVEAL_FALLBACK_MS,
): void {
  let revealTimer: ReturnType<typeof setTimeout> | null = null;
  const reveal = (reason: string) => {
    if (revealTimer) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
    if (!revealDesktopWindow(win)) return;
    logger.info(`[createWindow] window revealed (${label}, ${reason})`);
  };
  win.once("ready-to-show", () => reveal("ready-to-show"));
  revealTimer = setTimeout(() => reveal("fallback-timeout"), fallbackMs);
  win.webContents.once("did-fail-load", () => reveal("did-fail-load"));
  win.webContents.once("render-process-gone", () => reveal("render-process-gone"));
  win.once("closed", () => {
    if (revealTimer) clearTimeout(revealTimer);
  });
}

/**
 * Spawns a Local Host once the runtime environment patch is available, or with the precomputed fallback
 * patch after the wait times out or fails. `isCurrent` abandons a superseded attempt (window closed, a newer
 * renderer load); `registerCancel` lets the caller cancel the wait.
 */
export async function spawnHostWhenRuntimeEnvironmentReady(options: {
  win: BrowserWindow;
  label: string;
  logger: StartupLogger;
  awaitFirstHostSpawnDecision?: () => Promise<void>;
  runtimeProcessEnvPatchPromise?: Promise<Record<string, string>>;
  runtimeProcessEnvFallbackPatch: Record<string, string>;
  runtimeProcessEnvWaitTimeoutMs?: number;
  /**
   * Applied to the chosen patch right before the Host spawns, so state that changed after the patch
   * was prepared (the Touch ID SSH gate, specs/touch-id-ssh-auth.md) is current. A failure keeps the patch.
   */
  finalizeRuntimeProcessEnvPatch?: (patch: Record<string, string>) => Promise<Record<string, string>>;
  isCurrent: () => boolean;
  spawn: (runtimeProcessEnvPatch: Record<string, string>) => void;
  registerCancel: (cancel: () => void) => void;
  reason: string;
}): Promise<void> {
  // The first Local Host must wait for the grid decision; without a callback there is no await, so tests
  // and callers keep a synchronous path.
  if (options.awaitFirstHostSpawnDecision) {
    await options.awaitFirstHostSpawnDecision();
  }
  const spawnNow = (runtimeProcessEnvPatch: Record<string, string>) => {
    if (options.isCurrent() && !options.win.isDestroyed()) options.spawn(runtimeProcessEnvPatch);
  };
  const spawnIfCurrent = (runtimeProcessEnvPatch: Record<string, string>) => {
    const finalize = options.finalizeRuntimeProcessEnvPatch;
    if (!finalize) return spawnNow(runtimeProcessEnvPatch);
    void finalize(runtimeProcessEnvPatch).then(spawnNow, (error: unknown) => {
      options.logger.warn(`[createWindow] runtime env finalize failed (${options.label}, ${options.reason}):`, error);
      spawnNow(runtimeProcessEnvPatch);
    });
  };
  if (!options.runtimeProcessEnvPatchPromise) {
    spawnIfCurrent(options.runtimeProcessEnvFallbackPatch);
    return;
  }
  let settled = false;
  const waitTimeoutMs =
    options.runtimeProcessEnvWaitTimeoutMs ?? DEFAULT_RUNTIME_PROCESS_ENV_WAIT_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const cancelWait = () => {
    if (settled) return;
    settled = true;
    if (timeout) clearTimeout(timeout);
  };
  const completeWait = (runtimeProcessEnvPatch: Record<string, string>) => {
    if (settled) return;
    settled = true;
    if (timeout) clearTimeout(timeout);
    spawnIfCurrent(runtimeProcessEnvPatch);
  };
  options.registerCancel(cancelWait);
  timeout = setTimeout(() => {
    options.logger.warn(
      `[createWindow] runtime env prewarm exceeded ${waitTimeoutMs}ms (${options.label}, ${options.reason}), using shell-free fallback`,
    );
    completeWait(options.runtimeProcessEnvFallbackPatch);
  }, waitTimeoutMs);
  void options.runtimeProcessEnvPatchPromise.then(completeWait, (error) => {
    options.logger.warn(
      `[createWindow] runtime env prewarm failed (${options.label}, ${options.reason}), using shell-free fallback:`,
      error,
    );
    // Main always has a precomputed fallback patch; the Host never runs the login shell itself.
    completeWait(options.runtimeProcessEnvFallbackPatch);
  });
}
