/**
 * IPC handlers and status broadcast for acceleration component lifecycle
 * (specs/acceleration-component-provenance-row3250.md).
 */
import { BrowserWindow, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import type { AccelerationComponentsStatus } from "@orvlet/shared/acceleration-components";
import type { AccelerationComponentManager } from "./accelerationComponentContract.js";

export function broadcastAccelerationComponentsStatus(status: AccelerationComponentsStatus): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(PlatformChannels.AccelerationComponentsStatusChanged, status);
    }
  }
}

export function registerAccelerationComponentIpc(manager: AccelerationComponentManager): void {
  ipcMain.handle(PlatformChannels.AccelerationComponentsGetStatus, () => manager.status());
  ipcMain.handle(PlatformChannels.AccelerationComponentsRecordConsent, (_event, payload: unknown) =>
    manager.recordConsent(payload),
  );
  ipcMain.handle(PlatformChannels.AccelerationComponentsSetChannel, (_event, payload: unknown) =>
    manager.setChannel(payload),
  );
  ipcMain.handle(PlatformChannels.AccelerationComponentsPreview, (_event, payload: unknown) =>
    manager.preview(payload),
  );
  ipcMain.handle(PlatformChannels.AccelerationComponentsInstall, (_event, payload: unknown) =>
    manager.install(payload),
  );
  ipcMain.handle(PlatformChannels.AccelerationComponentsSelect, (_event, payload: unknown) =>
    manager.select(payload),
  );
  ipcMain.handle(PlatformChannels.AccelerationComponentsRollback, (_event, payload: unknown) =>
    manager.rollback(payload),
  );
  ipcMain.handle(PlatformChannels.AccelerationComponentsRemove, (_event, payload: unknown) =>
    manager.remove(payload),
  );
  ipcMain.handle(PlatformChannels.AccelerationComponentsInspectHealth, (_event, payload: unknown) =>
    manager.inspectHealth(payload),
  );
}
