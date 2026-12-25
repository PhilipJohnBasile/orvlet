// IPC for simulator ownership events (specs/browser-pane-refresh-2026-10.md, row 1808).
import { ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { createSimulatorLifecycleManager, shutdownSimulatorWithSimctl, type SimulatorLifecycleManager } from "./simulatorLifecycle.js";

export function registerSimulatorLifecycleIpc(options: {
  /** Web contents ids of the main and task windows allowed to report. */
  allowedSenderIds(): ReadonlySet<number>;
  logger: { info(message: string): void; warn(message: string): void };
}): SimulatorLifecycleManager {
  const manager = createSimulatorLifecycleManager({ shutdown: shutdownSimulatorWithSimctl, logger: options.logger });
  ipcMain.handle(PlatformChannels.SimulatorLifecycleEvent, (event, payload: unknown) => {
    if (process.platform !== "darwin" || !options.allowedSenderIds().has(event.sender.id)) return false;
    return manager.handle(payload);
  });
  return manager;
}
