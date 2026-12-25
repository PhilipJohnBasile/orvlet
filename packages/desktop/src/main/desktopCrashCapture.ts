import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { app, crashReporter, type BrowserWindow, type WebContents } from "electron";
import { getAppConfigDir } from "@orvlet/services/node";
import { runCrashArchive, type CrashCaptureLogger, type CrashCapturePaths } from "./crashDumpArchive.js";
export * from "./desktopCrashRecoveryMain.js";
export type { CrashCaptureLogger, CrashCapturePaths } from "./crashDumpArchive.js";

const CRASH_ARCHIVE_RETRY_DELAYS_MS = [1_500, 5_000] as const;

function resolveCrashCapturePaths(): CrashCapturePaths {
  const rootDir = join(getAppConfigDir(), "crash");
  return {
    rootDir,
    stagingDir: join(rootDir, "live"),
    archiveDir: join(rootDir, "archive"),
  };
}

let hasStartedLocalCrashReporter = false;
let registeredCrashEventMonitor = false;

function scheduleCrashArchive(
  logger: CrashCaptureLogger,
  paths: CrashCapturePaths,
  source: string,
) {
  // Archive twice with a delay: Crashpad may still be writing the new dump.
  for (const delayMs of CRASH_ARCHIVE_RETRY_DELAYS_MS) {
    const timer = setTimeout(() => void runCrashArchive(logger, paths, source), delayMs);
    timer.unref?.();
  }
}

/**
 * Archives dumps left by earlier runs. Runs asynchronously after startup so copying and pruning
 * never block a window.
 */
export function archiveCrashDumpsFromEarlierRuns(
  logger: CrashCaptureLogger,
  paths: CrashCapturePaths,
): Promise<void> {
  return runCrashArchive(logger, paths, "startup");
}

/**
 * Configure local-only crash capture: Crashpad writes minidumps under the app config directory and
 * they stay in the local archive outside Export logs. Nothing is ever uploaded (`uploadToServer: false`, no
 * submit URL). The only synchronous steps are creating the live directory and starting the reporter;
 * archiving runs later (`archiveCrashDumpsFromEarlierRuns`).
 */
export function initializeCrashCapture(logger: CrashCaptureLogger): CrashCapturePaths {
  const paths = resolveCrashCapturePaths();
  mkdirSync(paths.stagingDir, { recursive: true });
  app.setPath("crashDumps", paths.stagingDir);

  if (!hasStartedLocalCrashReporter) {
    hasStartedLocalCrashReporter = true;
    crashReporter.start({
      productName: app.name || app.getName(),
      uploadToServer: false,
      compress: true,
    });
    logger.info("[crash-capture] local crashReporter started without remote upload");
  }

  logger.info(
    `[crash-capture] configured local-only stagingDir=${paths.stagingDir} archiveDir=${paths.archiveDir}`,
  );
  return paths;
}

interface CrashEventMonitorHooks {
  onRenderProcessGone?: (
    webContents: WebContents,
    details: { reason: string; exitCode: number },
  ) => void;
  onChildProcessGone?: (details: {
    type: string;
    reason: string;
    exitCode: number;
    serviceName?: string;
    name?: string;
  }) => void;
  onBrowserWindowCreated?: (win: BrowserWindow) => void;
  /**
   * Copy new dumps to the archive after a process-gone event. Off unless asked: the archive step
   * uses synchronous file I/O, so Main otherwise archives dumps once at the next launch.
   */
  archiveDumpsOnProcessGone?: boolean;
}

function resolveProcessGoneLogLevel(reason: string): "info" | "warn" {
  // Electron also reports controlled stops (clean-exit, killed) as gone events; those are lifecycle
  // facts, not crashes, so they are logged as info.
  return reason === "clean-exit" || reason === "killed" ? "info" : "warn";
}

/**
 * Only the scheme of a page address goes into the log ("https:", "file:", "orvlet:"), never the
 * address itself: URLs can hold browsing history, file paths and tokens.
 */
export function describeUrlSchemeForLog(url: string): string {
  if (!url) return "none";
  try {
    return new URL(url).protocol;
  } catch {
    return "unparsed";
  }
}

export function registerCrashEventMonitor(
  logger: CrashCaptureLogger,
  paths: CrashCapturePaths,
  hooks?: CrashEventMonitorHooks,
): void {
  if (registeredCrashEventMonitor) {
    return;
  }
  registeredCrashEventMonitor = true;

  app.on("render-process-gone", (_event, webContents, details) => {
    logger[resolveProcessGoneLogLevel(details.reason)]("[crash-capture] render-process-gone:", {
      webContentsId: webContents.id,
      reason: details.reason,
      exitCode: details.exitCode,
      name: webContents.getType(),
      urlScheme: describeUrlSchemeForLog(webContents.getURL()),
    });
    hooks?.onRenderProcessGone?.(webContents, details);
    // When asked, copy the new dump to <app config dir>/crash/archive for Export logs.
    if (hooks?.archiveDumpsOnProcessGone) scheduleCrashArchive(logger, paths, "render-process-gone");
  });

  app.on("child-process-gone", (_event, details) => {
    logger[resolveProcessGoneLogLevel(details.reason)](
      "[crash-capture] child-process-gone:",
      details,
    );
    hooks?.onChildProcessGone?.(details);
    if (hooks?.archiveDumpsOnProcessGone) scheduleCrashArchive(logger, paths, "child-process-gone");
  });

  app.on("browser-window-created", (_, win) => {
    hooks?.onBrowserWindowCreated?.(win);
    if (!hooks?.onBrowserWindowCreated) {
      win.webContents.on("unresponsive", () => {
        logger.warn("[crash-capture] window became unresponsive:", {
          windowId: win.id,
          webContentsId: win.webContents.id,
          urlScheme: describeUrlSchemeForLog(win.webContents.getURL()),
        });
      });
    }
  });
}

/** How long after startup dumps from earlier runs are archived, off the window's critical path. */
export const CRASH_ARCHIVE_STARTUP_DELAY_MS = 5_000;

/**
 * Starts local crash capture for Main: the local-only reporter, the crash event monitor, and a
 * delayed asynchronous archive of earlier dumps. Returns null, after logging, if capture cannot
 * start; Orvlet then runs without it.
 */
export function startLocalCrashCapture(logger: CrashCaptureLogger): CrashCapturePaths | null {
  let paths: CrashCapturePaths;
  try {
    paths = initializeCrashCapture(logger);
  } catch (error) {
    logger.warn("[crash-capture] local crash capture is unavailable:", error);
    return null;
  }
  try {
    registerCrashEventMonitor(logger, paths);
  } catch (error) {
    logger.warn("[crash-capture] crash event monitor is unavailable:", error);
  }
  const timer = setTimeout(
    () => void archiveCrashDumpsFromEarlierRuns(logger, paths),
    CRASH_ARCHIVE_STARTUP_DELAY_MS,
  );
  timer.unref?.();
  return paths;
}
