import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { normalize } from "node:path";
import { resolveMacPrivacySettingsUrl } from "@orvlet/shared";
import { revealsInFinder } from "./desktopRevealPath.js";
import {
  defaultConfirmExecutableFileOpen,
  isExecutableFilePath,
  type ConfirmExecutableFileOpen,
} from "./file-open-apps/executableOpenGuard.js";
import { openDesktopPath } from "./file-open-apps/openDesktopPath.js";
import type { BrowserWindow } from "electron";
import { shell } from "electron";

type DesktopIpcLogger = {
  info?: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
};

export interface ExecutableOpenGuardDeps {
  confirmExecutableOpen?: ConfirmExecutableFileOpen;
  platform?: NodeJS.Platform;
}

async function confirmBeforeShellOpenPath(
  originalPath: string,
  resolvedPath: string,
  logger: DesktopIpcLogger,
  logScope: string,
  deps: ExecutableOpenGuardDeps = {},
): Promise<boolean> {
  if (!(await isExecutableFilePath(originalPath, deps.platform))) {
    return true;
  }
  const promptPath = (await isExecutableFilePath(resolvedPath, deps.platform))
    ? resolvedPath
    : originalPath;
  const confirm = deps.confirmExecutableOpen ?? defaultConfirmExecutableFileOpen;
  if (await confirm(promptPath)) {
    return true;
  }
  logger.info?.(`[${logScope}] User cancelled opening executable file`, { path: promptPath });
  return false;
}

export async function handleOpenPrivacyAndSecuritySettings(
  rawPane: unknown,
  deps: {
    platform?: NodeJS.Platform;
    openExternal?: (url: string) => Promise<void>;
  } = {},
): Promise<boolean> {
  const targetUrl = resolveMacPrivacySettingsUrl(rawPane);
  if (!targetUrl) {
    throw new Error("Invalid macOS Privacy & Security settings pane.");
  }
  if ((deps.platform ?? process.platform) !== "darwin") return false;
  await (deps.openExternal ?? ((url) => shell.openExternal(url)))(targetUrl);
  return true;
}

export async function openPathInDefaultApp(
  rawPath: string,
  logger: DesktopIpcLogger,
  deps: ExecutableOpenGuardDeps = {},
): Promise<{ success: boolean; error?: string; cancelled?: boolean }> {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) {
    const error = "empty path";
    logger.warn("[open-external] Local documents open failure", { path: rawPath, error });
    return { success: false, error };
  }

  const normalized = normalize(trimmed);
  let target = normalized;
  try {
    target = await realpath(normalized);
  } catch {
    // When the path does not exist or cannot be resolved, still try the normalized original path so the OS reports the real error.
  }

  if (!(await confirmBeforeShellOpenPath(normalized, target, logger, "open-external", deps))) {
    return { success: true, cancelled: true };
  }

  try {
    const error = await openDesktopPath(target, deps.platform);
    if (error) {
      logger.warn("[open-external] Local documents open failure", { path: target, error });
      return { success: false, error };
    }
    logger.info?.("[open-external] Local documents opened successfully", { path: target });
    return { success: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("[open-external] Local documents open failure", { path: target, error: message });
    return { success: false, error: message };
  }
}

export async function openPathInFileManager(
  rawPath: string,
  logger: DesktopIpcLogger,
  deps: ExecutableOpenGuardDeps = {},
): Promise<{ success: boolean; error?: string; cancelled?: boolean }> {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) {
    return { success: false, error: "empty path" };
  }
  const normalized = normalize(trimmed);
  let target = normalized;
  try {
    target = await realpath(normalized);
  } catch {
    // When the path does not exist or cannot be resolved, still try the normalized path so permission/existence errors surface.
  }

  const platform = deps.platform ?? process.platform;
  if (platform === "darwin") {
    return openDarwinPathInFileManager(normalized, target, logger, deps);
  }

  if (!(await confirmBeforeShellOpenPath(normalized, target, logger, "open-in-file-manager", deps))) {
    return { success: true, cancelled: true };
  }

  const error = await openDesktopPath(target, platform);
  if (error) {
    logger.warn("[open-in-file-manager] desktop handoff failed", {
      path: target,
      error,
    });
    return { success: false, error };
  }
  return { success: true };
}

export async function captureWindowScreenshot(senderWindow: BrowserWindow | null) {
  if (!senderWindow || senderWindow.isDestroyed()) {
    return null;
  }

  // Capture the active window in Main so error feedback reflects the visible state without renderer screen-recording prompts.
  const image = await senderWindow.webContents.capturePage();
  const buffer = image.toPNG();
  return {
    dataBase64: buffer.toString("base64"),
    filename: `orvlet-error-${new Date().toISOString().replace(/[:.]/g, "-")}.png`,
    contentType: "image/png",
    size: buffer.byteLength,
  };
}

async function openDarwinPathInFileManager(
  normalized: string,
  target: string,
  logger: DesktopIpcLogger,
  deps: ExecutableOpenGuardDeps = {},
): Promise<{ success: boolean; error?: string; cancelled?: boolean }> {
  const runOpen = (args: string[]) =>
    new Promise<void>((resolve, reject) => {
      execFile("open", args, (error) => (error ? reject(error) : resolve()));
    });

  // A file or a package bundle (an .app, a .gputrace) is revealed in Finder; `open` would launch it
  // in its default app (Xcode for a GPU trace) instead (specs/orvlet-engine-power-and-diagnostics.md).
  const reveal = await revealsInFinder(target, normalized);
  try {
    await runOpen(reveal ? ["-R", target] : [target]);
    return { success: true };
  } catch (firstError) {
    if (reveal) {
      return { success: false, error: firstError instanceof Error ? firstError.message : String(firstError) };
    }
    try {
      await runOpen(["-a", "Finder", target]);
      return { success: true };
    } catch (finderError) {
      if (!(await confirmBeforeShellOpenPath(normalized, target, logger, "open-in-file-manager", deps))) {
        return { success: true, cancelled: true };
      }
      const shellMessage = await openDesktopPath(target, "darwin");
      if (!shellMessage) {
        return { success: true };
      }
      logger.warn("[open-in-file-manager] macOS Opening the directory failed", {
        path: target,
        shellMessage,
        firstError: firstError instanceof Error ? firstError.message : String(firstError),
        finderError: finderError instanceof Error ? finderError.message : String(finderError),
      });
      return { success: false, error: shellMessage };
    }
  }
}
