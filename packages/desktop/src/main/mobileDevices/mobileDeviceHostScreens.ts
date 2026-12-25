// Merges the devices of SSH hosts into the device screens (row 3165, specs/device-ssh-hosts.md): remote devices are
// listed beside local ones labelled by host, captured over SSH and (Android only) given input over SSH. Local
// behaviour is untouched when no host is saved.
import type { MobileDeviceScreens } from "./mobileDeviceScreens.js";
import { parseRemoteDeviceId, type DeviceHosts } from "./deviceSshHosts.js";

export function withDeviceHosts(local: MobileDeviceScreens, hosts: DeviceHosts): MobileDeviceScreens {
  return {
    ...local,
    async list() {
      const base = await local.list();
      const remote = await hosts.devices().catch(() => ({ devices: [], notes: [] }));
      return { ...base, supported: base.supported || remote.devices.length > 0, devices: [...base.devices, ...remote.devices], notes: [...base.notes, ...remote.notes] };
    },
    capture(request) {
      return parseRemoteDeviceId(request.deviceId) ? hosts.capture(request.deviceId) : local.capture(request);
    },
    sendInput(request, ownerId) {
      const target = typeof request === "object" && request !== null ? (request as { deviceId?: unknown; input?: unknown }) : {};
      if (typeof target.deviceId === "string" && parseRemoteDeviceId(target.deviceId)) {
        return hosts.input(target.deviceId, target.input as never);
      }
      return local.sendInput(request, ownerId);
    },
    async dispose() {
      hosts.closeAll();
      await local.dispose();
    },
  };
}
