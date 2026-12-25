// IPC for simulator controls and capture (specs/ios-simulator-stream.md, row 1802).
import { ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import type { SimulatorControls } from "./simulatorControls.js";

export function registerSimulatorControlsIpc(options: {
  controls: SimulatorControls;
  allowedSenderIds(): ReadonlySet<number>;
}): void {
  const refused = { ok: false as const, code: "not_supported", message: "Simulator controls are available on macOS in the app windows." };
  const allowed = (senderId: number) => process.platform === "darwin" && options.allowedSenderIds().has(senderId);
  ipcMain.handle(PlatformChannels.SimulatorControlsMenu, (event) => (allowed(event.sender.id) ? options.controls.menu() : refused));
  ipcMain.handle(PlatformChannels.SimulatorControlsAction, (event, request: unknown) =>
    allowed(event.sender.id) ? options.controls.control(request) : refused,
  );
}
