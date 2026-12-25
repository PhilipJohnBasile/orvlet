import type { RemoteTarget, RemoteTargetSnapshot } from "@orvlet/shared";
import { formatRemoteWorkspaceTargetSubtitle } from "./remoteWorkspaceHistoryIdentity.js";

/**
 * What the sidebar row of a remote workspace shows about its connection. It holds every part of the
 * workspace identity (`buildRemoteWorkspaceIdentity`), so two workspaces with the same folder path
 * never show the same details (specs/ssh-remote-workspaces.md, "Restart and reconnect").
 */
export interface RemoteWorkspaceTooltipDetails {
  /** Readable connection for non-SSH targets ("Docker · web", "Dev Container · me@host"); null for SSH. */
  connectionLabel: string | null;
  /** SSH config alias, when the SSH target came from one. */
  alias: string | null;
  /**
   * `user@host:port` of an SSH target, or of the SSH host that runs a Dev Container; null for other
   * targets (a Dev Container on this Mac says so in `connectionLabel`).
   */
  hostLabel: string | null;
  /** A Dev Container's project folder on its execution host; null for other targets. */
  projectFolder: string | null;
  workspacePath: string;
}

function formatSshHostLabel(target: { username: string; host: string; port?: number }): string {
  return `${target.username.trim()}@${target.host.trim()}:${target.port ?? 22}`;
}

export function getRemoteWorkspaceTooltipDetails(tab: {
  workspacePath: string;
  remoteTarget?: RemoteTarget | RemoteTargetSnapshot;
}): RemoteWorkspaceTooltipDetails | null {
  const target = tab.remoteTarget;
  if (!target) {
    return null;
  }
  if (target.kind === "ssh") {
    return {
      connectionLabel: null,
      alias: target.sshConfigAlias?.trim() || null,
      hostLabel: formatSshHostLabel(target),
      projectFolder: null,
      workspacePath: tab.workspacePath,
    };
  }
  if (target.kind === "devcontainer") {
    return {
      connectionLabel: formatRemoteWorkspaceTargetSubtitle(target),
      alias: null,
      hostLabel: target.sshTarget ? formatSshHostLabel(target.sshTarget) : null,
      projectFolder: target.workspaceFolder,
      workspacePath: tab.workspacePath,
    };
  }
  return {
    connectionLabel: formatRemoteWorkspaceTargetSubtitle(target),
    alias: null,
    hostLabel: null,
    projectFolder: null,
    workspacePath: tab.workspacePath,
  };
}
