import type { RemoteResourcePackageSelection } from "./remoteResourcePackages.js";
import type { SshConfirmedHostKey } from "./sshHostKeyPrompt.js";

/** One jump host (ProxyJump hop). Hops authenticate with their own key path, else the target's key and the SSH agent. */
export interface SshJumpHostTarget {
  host: string;
  port?: number;
  username: string;
  privateKeyPath?: string;
}

export interface SSHConnectOptions {
  kind: "ssh";
  host: string;
  port?: number;
  username: string;
  sshConfigAlias?: string;
  password?: string;
  privateKeyPath?: string;
  privateKeyPassphrase?: string;
  resourcePackages?: RemoteResourcePackageSelection;
  /** Jump hosts in order, like `ssh -J hop1,hop2` (specs/ssh-jump-host-routing.md). */
  jumpHosts?: SshJumpHostTarget[];
  /** Absolute folder on the remote host for new task worktrees (specs/ssh-remote-workspaces.md, row 1919). */
  worktreeFolder?: string;
  /** One-shot answers to unknown-host prompts; never saved (specs/ssh-host-key-verification.md). */
  confirmedHostKeys?: SshConfirmedHostKey[];
}

export interface WSLConnectOptions {
  kind: "wsl";
  distro?: string;
  user?: string;
}

export interface DockerConnectOptions {
  kind: "docker";
  container: string;
}

/** Start the project's standard Dev Container on this Mac or a selected SSH host. */
export interface DevContainerConnectOptions {
  kind: "devcontainer";
  /** Workspace folder as seen by the host running the Dev Container CLI. */
  workspaceFolder: string;
  /** When omitted, the Dev Container CLI runs on this Mac. */
  sshTarget?: SSHConnectOptions;
}

export type RemoteTarget =
  | SSHConnectOptions
  | WSLConnectOptions
  | DockerConnectOptions
  | DevContainerConnectOptions;

/** Removal should only exist in the current connection process secret, For long-term memory status and cross-process repackage. */
function stripSshTargetSecrets(target: SSHConnectOptions): SSHConnectOptions {
  const {
    password: _password,
    privateKeyPassphrase: _privateKeyPassphrase,
    confirmedHostKeys: _confirmedHostKeys,
    ...sanitized
  } = target;
  return sanitized;
}

export function stripRemoteTargetSecrets(target: SSHConnectOptions): SSHConnectOptions;
export function stripRemoteTargetSecrets(target: DevContainerConnectOptions): DevContainerConnectOptions;
export function stripRemoteTargetSecrets(target: WSLConnectOptions): WSLConnectOptions;
export function stripRemoteTargetSecrets(target: DockerConnectOptions): DockerConnectOptions;
export function stripRemoteTargetSecrets(target: RemoteTarget): RemoteTarget;
export function stripRemoteTargetSecrets(target: RemoteTarget): RemoteTarget {
  if (target.kind === "ssh") {
    return stripSshTargetSecrets(target);
  }

  if (target.kind === "devcontainer" && target.sshTarget) {
    return {
      ...target,
      sshTarget: stripSshTargetSecrets(target.sshTarget),
    };
  }

  return target;
}
