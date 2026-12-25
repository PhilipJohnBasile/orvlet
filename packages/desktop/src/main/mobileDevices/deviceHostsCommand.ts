// Settings → Devices command handling (row 3165, specs/device-ssh-hosts.md). Electron-free so it can be tested.
import type { DeviceHostsCommand, DeviceHostsResult } from "@orvlet/shared/device-hosts";
import type { DeviceHosts } from "./deviceSshHosts.js";

export async function runDeviceHostsCommand(hosts: DeviceHosts, request: unknown): Promise<DeviceHostsResult> {
  const view = async () => (await hosts.list()).map(({ id, alias, user, port, identityFile }) => ({ id, alias, port, ...(user ? { user } : {}), ...(identityFile ? { identityFile } : {}) }));
  if (typeof request !== "object" || request === null) return { ok: false, code: "invalid_request", message: "That request is not valid." };
  const command = request as DeviceHostsCommand;
  const text = (value: unknown, max: number) => (typeof value === "string" && value.length <= max ? value : "");
  switch (command.kind) {
    case "list":
      return { ok: true, hosts: await view() };
    case "add": {
      const added = await hosts.add(command);
      return added.ok ? { ok: true, hosts: await view() } : { ok: false, code: "invalid_host", message: added.message, hosts: await view() };
    }
    case "remove":
      await hosts.remove(text(command.hostId, 64));
      return { ok: true, hosts: await view() };
    case "test": {
      const tested = await hosts.test(text(command.hostId, 64));
      if (tested.ok) return { ok: true, hosts: await view(), lines: tested.lines };
      if (tested.kind === "unknown-host-key") return { ok: false, code: "unknown_host_key", message: tested.message, hosts: await view(), unknownKey: { keyType: tested.keyType, keyBase64: tested.keyBase64, fingerprint: tested.fingerprint } };
      return { ok: false, code: "test_failed", message: tested.message, hosts: await view() };
    }
    case "trust": {
      const keyType = text(command.keyType, 64);
      const keyBase64 = text(command.keyBase64, 2048);
      if (!/^[A-Za-z0-9@._-]+$/u.test(keyType) || !/^[A-Za-z0-9+/]+={0,3}$/u.test(keyBase64)) return { ok: false, code: "invalid_request", message: "That host key is not valid." };
      const ok = await hosts.trust(text(command.hostId, 64), { keyType, keyBase64 });
      return ok ? { ok: true, hosts: await view() } : { ok: false, code: "unknown_host", message: "That host is not in the list.", hosts: await view() };
    }
    default:
      return { ok: false, code: "invalid_request", message: "That request is not valid." };
  }
}
