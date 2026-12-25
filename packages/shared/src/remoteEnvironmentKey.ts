import type { RemoteTarget } from "./remoteTarget.js";
import { buildSshRemoteHostKey } from "./remoteSshHostKey.js";

/**
 * Stability level/status of the Provider Provisioning Wait Environment; must not be mixed with workspace/session identity.
 */
export function buildRemoteEnvironmentKey(target: RemoteTarget): string {
  switch (target.kind) {
    case "ssh":
      return `ssh:${buildSshRemoteHostKey(target)}`;
    case "wsl":
      return `wsl:${target.distro?.trim() || "<default>"}\0${target.user?.trim() || "<default>"}`;
    case "devcontainer": {
      const host = target.sshTarget
        ? buildSshRemoteHostKey(target.sshTarget)
        : "local";
      return `devcontainer:${encodeURIComponent(
        JSON.stringify({ host, workspaceFolder: target.workspaceFolder }),
      )}`;
    }
    case "docker":
      return `docker:${target.container.trim()}`;
  }
}
