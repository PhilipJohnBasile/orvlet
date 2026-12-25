import type { AppSettings } from "@orvlet/shared";
import type { BrowserWindow, Details, Event, MessageBoxOptions } from "electron";
import { app, dialog } from "electron";
import {
  buildGpuCrashRecoveryMessage,
  buildGpuCrashRecoverySaveError,
  GpuCrashRecoveryController,
} from "./gpuCrashRecoveryController.js";

/** Install before app readiness to capture GPU failures during window startup. */
export function installDesktopGpuCrashRecovery(options: {
  enabledAtStartup: boolean;
  settingService: {
    get(): Promise<Pick<AppSettings, "desktopChromiumHardwareAccelerationEnabled">>;
    update(patch: Pick<AppSettings, "desktopChromiumHardwareAccelerationEnabled">): Promise<void>;
  };
  getParent(): BrowserWindow | null;
  preferenceSaved(): void;
  relaunch(): Promise<void>;
  isQuitting(): boolean;
  logger: { info(message: string): void; warn(message: string): void };
}) {
  let disposed = false;
  async function showMessageBox(copy: MessageBoxOptions): Promise<number> {
    await app.whenReady();
    if (disposed || options.isQuitting()) return 0;
    const parent = options.getParent();
    const result =
      parent && !parent.isDestroyed()
        ? await dialog.showMessageBox(parent, copy)
        : await dialog.showMessageBox(copy);
    return result.response;
  }
  const controller = new GpuCrashRecoveryController({
    ...options,
    readEnabled: async () =>
      (await options.settingService.get()).desktopChromiumHardwareAccelerationEnabled ?? true,
    persistDisabled: () =>
      options.settingService.update({ desktopChromiumHardwareAccelerationEnabled: false }),
    askRestart: async () =>
      (await showMessageBox(buildGpuCrashRecoveryMessage())) === 1 ? "restart" : "later",
    askRetry: async () =>
      (await showMessageBox(buildGpuCrashRecoverySaveError())) === 1 ? "retry" : "later",
  });
  const onChildProcessGone = (event: Event, details: Details) => {
    void controller.observe(details, event);
  };
  function dispose() {
    if (disposed) return;
    disposed = true;
    controller.dispose();
    app.off("child-process-gone", onChildProcessGone);
    app.off("will-quit", dispose);
  }
  app.on("child-process-gone", onChildProcessGone);
  app.on("will-quit", dispose);
  return { dispose, preferenceChanged: () => controller.preferenceChanged() };
}
