// Help ▸ Troubleshooting (specs/native-desktop-edges.md, section 3). Every action is local: logs are
// shown in Finder, the diagnostic report is written to the export folder and revealed, and the
// GPU and cache actions ask first and then restart. Nothing is uploaded.
import { open, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow, MessageBoxOptions } from "electron";
import { openDesktopPath } from "./file-open-apps/openDesktopPath.js";
import { app, dialog, screen, session, shell } from "electron";
import { getExportLogDir } from "@orvlet/services/node";
import { createAboutSnapshot, readBuildMetadata, resolveInstalledAppVersion } from "./about.js";
import { EMBEDDED_BROWSER_PARTITION } from "./browserDataManager.js";
import {
  diagnosticReportFileName,
  formatDiagnosticReport,
} from "./desktopDiagnosticReport.js";
import { sanitizeSensitiveLogContent } from "./exportLogs.js";
import { flushMainLog, getLogDir } from "./logger.js";

const LOG_TAIL_BYTES = 256 * 1024;

type Logger = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

function showMessageBox(parent: BrowserWindow | null | undefined, options: MessageBoxOptions) {
  return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
}

async function showError(parent: BrowserWindow | null | undefined, message: string, detail: string) {
  await showMessageBox(parent, { type: "error", buttons: ["OK"], message, detail });
}

export async function showLogsFolder(logger: Logger, parent?: BrowserWindow | null): Promise<void> {
  const logDir = getLogDir();
  await mkdir(logDir, { recursive: true });
  const failure = await openDesktopPath(logDir);
  if (failure) {
    logger.warn("[troubleshooting] failed to open the log folder", { error: failure });
    await showError(parent, "The log folder couldn't be opened.", failure);
  }
}

function todayLogFileName(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.log`;
}

async function readLogTail(path: string): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(path, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const text = buffer.toString("utf8");
    // Drop a partial first line when the read started mid-file.
    return size > length ? text.slice(text.indexOf("\n") + 1) : text;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  } finally {
    await handle?.close();
  }
}

/** The redacted report text; shared by the report file and the support bundle (row 1022). */
export async function buildDiagnosticReportText(options: {
  hardwareAccelerationEnabled: boolean;
  now?: Date;
}): Promise<string> {
  const now = options.now ?? new Date();
  const buildMetadata = readBuildMetadata();
  const about = createAboutSnapshot({
    appVersion: resolveInstalledAppVersion(app.getVersion(), buildMetadata),
    buildMetadata,
  });
  const metrics = app.getAppMetrics();
  return formatDiagnosticReport(
    {
      generatedAt: now,
      about,
      packaged: app.isPackaged,
      hardwareAccelerationEnabled: options.hardwareAccelerationEnabled,
      gpuFeatureStatus: { ...app.getGPUFeatureStatus() } as Record<string, string>,
      displays: screen.getAllDisplays().map((display) => ({
        width: display.size.width,
        height: display.size.height,
        scaleFactor: display.scaleFactor,
      })),
      processes: metrics.map((metric) => ({
        type: metric.type,
        workingSetKilobytes: metric.memory.workingSetSize,
      })),
      mainLogTail: await flushMainLog().then(() => readLogTail(join(getLogDir(), todayLogFileName(now)))),
      homeDir: homedir(),
    },
    sanitizeSensitiveLogContent,
  );
}

export async function generateDiagnosticReport(options: {
  logger: Logger;
  parent?: BrowserWindow | null;
  hardwareAccelerationEnabled: boolean;
}): Promise<string | null> {
  try {
    const now = new Date();
    const report = await buildDiagnosticReportText({
      hardwareAccelerationEnabled: options.hardwareAccelerationEnabled,
      now,
    });
    const outputDir = getExportLogDir();
    await mkdir(outputDir, { recursive: true });
    const reportPath = join(outputDir, diagnosticReportFileName(now));
    await writeFile(reportPath, report, { encoding: "utf8", mode: 0o600 });
    shell.showItemInFolder(reportPath);
    options.logger.info("[troubleshooting] diagnostic report written");
    return reportPath;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.logger.error("[troubleshooting] diagnostic report failed", { error: message });
    await showError(options.parent, "The diagnostic report couldn't be created.", message);
    return null;
  }
}

/** Copy of the GPU sheet; pure so it can be tested. */
export function buildGpuAccelerationConfirmation(currentlyEnabled: boolean) {
  return {
    type: "question" as const,
    buttons: ["Cancel", "Restart"],
    defaultId: 1,
    cancelId: 0,
    message: currentlyEnabled ? "Disable GPU acceleration?" : "Enable GPU acceleration?",
    detail: currentlyEnabled
      ? "Try this if windows flicker, stay blank or draw incorrectly. Orvlet restarts to apply it; running tasks are stopped."
      : "Orvlet restarts to use the graphics hardware again; running tasks are stopped.",
  };
}

export async function toggleGpuAcceleration(options: {
  parent?: BrowserWindow | null;
  currentlyEnabled: boolean;
  persist: (enabled: boolean) => Promise<void>;
  relaunch: () => Promise<void>;
  logger: Logger;
}): Promise<void> {
  const { response } = await showMessageBox(
    options.parent,
    buildGpuAccelerationConfirmation(options.currentlyEnabled),
  );
  if (response !== 1) return;
  try {
    await options.persist(!options.currentlyEnabled);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.logger.error("[troubleshooting] failed to save the GPU setting", { error: message });
    await showError(options.parent, "The setting couldn't be saved.", message);
    return;
  }
  options.logger.info(
    `[troubleshooting] GPU acceleration ${options.currentlyEnabled ? "disabled" : "enabled"}; restarting`,
  );
  await options.relaunch();
}

export function buildClearCacheConfirmation() {
  return {
    type: "question" as const,
    buttons: ["Cancel", "Clear and Restart"],
    defaultId: 1,
    cancelId: 0,
    message: "Clear cached web data and restart?",
    detail:
      "Clears the app's and the built-in browser's HTTP cache and compiled code cache. Tasks, settings, providers, cookies and sign-ins are kept. Orvlet restarts; running tasks are stopped.",
  };
}

export async function clearCacheAndRestart(options: {
  parent?: BrowserWindow | null;
  relaunch: () => Promise<void>;
  logger: Logger;
}): Promise<void> {
  const { response } = await showMessageBox(options.parent, buildClearCacheConfirmation());
  if (response !== 1) return;
  try {
    for (const target of [session.defaultSession, session.fromPartition(EMBEDDED_BROWSER_PARTITION)]) {
      await target.clearCache();
      await target.clearCodeCaches({});
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.logger.error("[troubleshooting] clearing the cache failed", { error: message });
    await showError(options.parent, "The cache couldn't be cleared.", message);
    return;
  }
  options.logger.info("[troubleshooting] cache cleared; restarting");
  await options.relaunch();
}
