// IPC for Settings → Devices (row 3165, specs/device-ssh-hosts.md): add, test, trust and remove SSH device hosts.
import { ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { runDeviceHostsCommand } from "./deviceHostsCommand.js";
import type { DeviceHosts } from "./deviceSshHosts.js";

export function registerDeviceHostsIpc(options: { hosts: DeviceHosts; allowedSenderIds(): ReadonlySet<number> }): void {
  ipcMain.handle(PlatformChannels.DeviceHostsCommand, (event, request: unknown) =>
    options.allowedSenderIds().has(event.sender.id) ? runDeviceHostsCommand(options.hosts, request) : { ok: false, code: "not_supported", message: "Devices are available in the app windows." },
  );
}
