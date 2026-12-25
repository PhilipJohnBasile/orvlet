import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { app, BrowserWindow, ipcMain, powerMonitor, shell } from "electron";
import {
  computerUsePermissionKindSchema,
  PlatformChannels,
  type ComputerUseStatus,
} from "@orvlet/shared";
import { createComputerUseController, type ComputerUseController } from "./computerUseController.js";
import { createComputerUseHelperClient } from "./computerUseHelperClient.js";
import { createComputerUseIndicator } from "./computerUseIndicator.js";
import { createTeachOverlay } from "./teachOverlayWindow.js";

/**
 * Wires Computer Use into Electron Main: resolves the helper, builds the controller and exposes
 * status, permission prompts and Stop to the renderer through `PlatformChannels`.
 */

interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

const PERMISSION_SETTINGS_URLS = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
} as const;

async function resolveHelperPath(): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  const path = app.isPackaged
    ? join(process.resourcesPath, "computer-use", "orvlet-computer-use")
    : join(app.getAppPath(), "resources", "computer-use", "orvlet-computer-use");
  try {
    await access(path, constants.X_OK);
    return path;
  } catch {
    return null;
  }
}

/** The running app bundle: Orvlet.app when packaged, Electron.app in development. */
function appBundlePath(): string | null {
  const executable = app.getPath("exe");
  const contents = dirname(dirname(executable));
  return contents.endsWith(".app/Contents") ? dirname(contents) : null;
}

async function readBundleIdentifier(bundlePath: string | null): Promise<string | null> {
  if (!bundlePath) return null;
  try {
    const plist = await readFile(join(bundlePath, "Contents", "Info.plist"), "utf8");
    return /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist)?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, payload);
  }
}

function broadcastStatus(status: ComputerUseStatus): void {
  broadcast(PlatformChannels.ComputerUseStatusChanged, status);
}

function sendPreviewToOwner(ownerWindowId: number, channel: string, payload: unknown): void {
  const owner = BrowserWindow.getAllWindows().find((window) => window.id === ownerWindowId);
  if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return;
  owner.webContents.send(channel, payload);
}

export async function createDesktopComputerUse(options: {
  logger: Logger;
  unhideAppsWhenFinished?: () => boolean | Promise<boolean>;
}): Promise<ComputerUseController> {
  const helperPath = await resolveHelperPath();
  const bundlePath = process.platform === "darwin" ? appBundlePath() : null;
  const bundleId = await readBundleIdentifier(bundlePath);
  let controller: ComputerUseController | null = null;
  const indicator = createComputerUseIndicator({
    onStop: () => void controller?.stop(),
    logger: options.logger,
  });
  controller = createComputerUseController({
    platform: process.platform,
    darwinMajorVersion: Number.parseInt(release().split(".")[0] ?? "0", 10) || 0,
    helperPath,
    createHelper: (executablePath) => createComputerUseHelperClient({ executablePath, logger: options.logger }),
    hostProcessIds: [process.pid],
    hostBundleIds: bundleId ? [bundleId] : [],
    indicator,
    // Teach mode outlines (specs/computer-use.md, "Teach mode"); macOS only, like Computer Use.
    ...(process.platform === "darwin" ? { teachOverlay: createTeachOverlay() } : {}),
    onStatusChanged: broadcastStatus,
    // Live preview (specs/computer-use.md, "Live preview"): frames stay in memory and are never logged.
    onPreviewFrame: (frame, ownerWindowId) =>
      sendPreviewToOwner(ownerWindowId, PlatformChannels.ComputerUsePreviewFrame, frame),
    onPreviewState: (state, ownerWindowId) =>
      sendPreviewToOwner(ownerWindowId, PlatformChannels.ComputerUsePreviewState, state),
    logger: options.logger,
    ...(options.unhideAppsWhenFinished ? { unhideAppsWhenFinished: options.unhideAppsWhenFinished } : {}),
    ...(bundlePath ? { permissionOwnerPath: bundlePath } : {}),
  });
  if (process.platform === "darwin") {
    // Lock refusal (specs/locked-screen-computer-use.md): the same powerMonitor pattern as
    // voiceMain.ts and chronicleMain.watchScreenLock. Unlock never resumes cancelled work.
    powerMonitor.on("lock-screen", () => controller.setScreenLocked(true));
    powerMonitor.on("unlock-screen", () => controller.setScreenLocked(false));
    options.logger.info(
      helperPath
        ? `[computer-use] helper available at ${helperPath}`
        : "[computer-use] helper not built; Computer Use is unavailable",
    );
  }
  return controller;
}

/** Registers the renderer handlers at once; they wait for the controller while it is created. */
export function registerComputerUseIpcHandlers(controllerPromise: Promise<ComputerUseController>): void {
  ipcMain.handle(PlatformChannels.GetComputerUseStatus, async () => (await controllerPromise).getStatus());
  ipcMain.handle(PlatformChannels.RequestComputerUsePermission, async (_event, kind: unknown) => {
    const parsed = computerUsePermissionKindSchema.safeParse(kind);
    if (!parsed.success) throw new Error("Unknown Computer Use permission.");
    return (await controllerPromise).requestPermission(parsed.data);
  });
  ipcMain.handle(PlatformChannels.OpenComputerUsePermissionSettings, async (_event, kind: unknown) => {
    const parsed = computerUsePermissionKindSchema.safeParse(kind);
    if (!parsed.success || process.platform !== "darwin") return;
    await shell.openExternal(PERMISSION_SETTINGS_URLS[parsed.data]);
  });
  ipcMain.handle(PlatformChannels.StopComputerUse, async () => (await controllerPromise).stop());
  ipcMain.handle(PlatformChannels.GetComputerUsePreviewState, async (event) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    return (await controllerPromise).getPreviewStateForWindow(
      ownerWindow && !ownerWindow.isDestroyed() ? ownerWindow.id : -1,
    );
  });
  // Refresh frames are captured only when the owning renderer shows its expanded preview panel.
  const watchedSenders = new Set<number>();
  ipcMain.on(PlatformChannels.SetComputerUsePreviewWanted, (event, wanted: unknown) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || ownerWindow.isDestroyed()) return;
    const id = ownerWindow.id;
    if (!watchedSenders.has(id)) {
      watchedSenders.add(id);
      event.sender.once("destroyed", () => {
        watchedSenders.delete(id);
        void controllerPromise.then((controller) => controller.setPreviewWanted(id, false)).catch(() => undefined);
      });
    }
    void controllerPromise
      .then((controller) => controller.setPreviewWanted(id, wanted === true))
      .catch(() => undefined);
  });
}
