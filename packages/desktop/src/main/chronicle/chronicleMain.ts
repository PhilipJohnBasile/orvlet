// Chronicle in Electron Main (specs/chronicle-screen-memory.md): builds the service on the
// screenshot-only Computer Use helper, applies settings and exposes status and delete.
import { BrowserWindow, ipcMain, powerMonitor } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { clampChronicleSettings, type ChronicleStatus, type ChronicleWindowPolicy } from "@orvlet/shared/chronicle";
import { chronicleStoreDir } from "@orvlet/shared/chronicle-node";
import type { ComputerUseController } from "../computerUse/computerUseController.js";
import { createChronicleService, type ChronicleService } from "./chronicleService.js";

export function createDesktopChronicle(options: {
  controller: Promise<ComputerUseController>;
  dataRoot: () => string;
  logger: { warn(message: string): void; info(message: string): void };
}): ChronicleService {
  const service = createChronicleService({
    storeDir: () => chronicleStoreDir(options.dataRoot()),
    capture: async () => {
      const result = await (await options.controller).captureFrontmostWindow();
      if (!result.ok) return { ok: false, code: result.code };
      return {
        ok: true,
        app: result.app,
        ...(result.bundleId ? { bundleId: result.bundleId } : {}),
        ...(result.windowTitle ? { windowTitle: result.windowTitle } : {}),
        mimeType: result.mimeType,
        data: result.data,
      };
    },
    recognizeText: async (image) => (await options.controller).recognizeText({ data: image.data }),
    onStatus: (status) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send(PlatformChannels.ChronicleStatusChanged, status);
      }
    },
    logger: options.logger,
  });
  ipcMain.handle(PlatformChannels.ChronicleGetStatus, (): ChronicleStatus =>
    process.platform === "darwin" ? service.status() : { state: "unavailable", reason: "Chronicle is available on macOS." },
  );
  ipcMain.handle(PlatformChannels.ChronicleDeleteAll, () => service.deleteAll());
  return service;
}

/**
 * Pauses screen capture (Chronicle and the demonstration recorder) while the Mac is locked or
 * asleep (specs/chronicle-screen-memory.md).
 */
export function watchScreenLock(targets: Array<{ setPaused(reason: "locked" | "asleep", paused: boolean): void }>): void {
  const set = (reason: "locked" | "asleep", value: boolean) => {
    for (const target of targets) target.setPaused(reason, value);
  };
  powerMonitor.on("lock-screen", () => set("locked", true));
  powerMonitor.on("unlock-screen", () => set("locked", false));
  powerMonitor.on("suspend", () => set("asleep", true));
  powerMonitor.on("resume", () => set("asleep", false));
}

let currentWindowPolicy: ChronicleWindowPolicy = { excludedApps: [], recordBrowsers: false };

/** The Never record list and browser rule, shared with the demonstration recorder. */
export function chronicleWindowPolicy(): ChronicleWindowPolicy {
  return currentWindowPolicy;
}

export function applyChronicleSettings(
  service: ChronicleService | null,
  settings: Parameters<typeof clampChronicleSettings>[0],
): void {
  const clamped = clampChronicleSettings(settings);
  currentWindowPolicy = { excludedApps: clamped.excludedApps, recordBrowsers: clamped.recordBrowsers };
  if (!service || process.platform !== "darwin") return;
  service.applySettings(clamped);
}
