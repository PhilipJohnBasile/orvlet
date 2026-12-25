import { normalizeSshWorktreeFolder, parseProxyJump } from "@orvlet/shared";
import type { RemoteTarget } from "@orvlet/shared";
import { isValidWslUser, normalizeRemoteResourcePackageSelection } from "@orvlet/shared";
import type {
  DevContainerExecutionHost,
  SSHAuthMethod,
} from "@/hooks/useRemoteConnectionForm.js";
import type { RemoteWizardStep } from "@/RemoteConnectionWizardChrome.js";

type WizardIntlLike = {
  formatMessage: (descriptor: { id: string }, values?: Record<string, string>) => string;
};

export interface RemoteConnectionFormSnapshot {
  kind: RemoteTarget["kind"];
  host: string;
  port: string;
  username: string;
  sshAuthMethod: SSHAuthMethod;
  selectedSshConfigAlias?: string | null;
  password: string;
  privateKeyPath: string;
  privateKeyPassphrase: string;
  /** ProxyJump text: `user@host:port,user@host2` (optional). */
  jumpHosts?: string;
  /** Absolute folder on the remote host for new task worktrees (optional). */
  worktreeFolder?: string;
  wslDistro: string;
  wslUser?: string;
  dockerContainer: string;
  manualDockerContainer?: string;
  devcontainerWorkspaceFolder?: string;
  devcontainerExecutionHost?: DevContainerExecutionHost;
}

export function getRemoteWizardStepCopy(
  intl: WizardIntlLike,
  step: RemoteWizardStep,
  kind: RemoteTarget["kind"],
) {
  switch (step) {
    case "kind":
      return {
        title: intl.formatMessage({ id: "remote.kindStepTitle" }),
        description: intl.formatMessage({ id: "remote.kindStepDescription" }),
      };
    case "settings":
      return {
        title: intl.formatMessage({ id: "remote.settingsStepTitle" }),
        description: intl.formatMessage(
          { id: "remote.settingsStepDescription" },
          {
            method: intl.formatMessage({ id: `remote.kind.${kind}` }),
          },
        ),
      };
    case "connecting":
      return {
        title: intl.formatMessage({ id: "remote.connectingStepTitle" }),
        description: intl.formatMessage(
          { id: "remote.connectingStepDescription" },
          {
            method: intl.formatMessage({ id: `remote.kind.${kind}` }),
          },
        ),
      };
    case "directory":
      return {
        title: intl.formatMessage({ id: "remote.selectDirectoryTitle" }),
        description: intl.formatMessage({ id: "remote.selectDirectoryDescription" }),
      };
  }
}

export function buildRemoteTarget(
  intl: WizardIntlLike,
  snapshot: RemoteConnectionFormSnapshot,
): { target?: RemoteTarget; errorMessage?: string } {
  switch (snapshot.kind) {
    case "ssh":
      if (!snapshot.host || !snapshot.username) {
        return {
          errorMessage: intl.formatMessage({ id: "ssh.validation.required" }),
        };
      }

      if (snapshot.sshAuthMethod === "password" && !snapshot.password) {
        return {
          errorMessage: intl.formatMessage({ id: "ssh.validation.passwordRequired" }),
        };
      }

      if (snapshot.sshAuthMethod === "privateKey" && !snapshot.privateKeyPath) {
        return {
          errorMessage: intl.formatMessage({ id: "ssh.validation.privateKeyRequired" }),
        };
      }

      const sshConfigAlias = snapshot.selectedSshConfigAlias?.trim();
      const jumpRoute = parseProxyJump(snapshot.jumpHosts ?? "", snapshot.username);
      if (jumpRoute.error) {
        return { errorMessage: jumpRoute.error };
      }

      const worktreeFolderText = snapshot.worktreeFolder?.trim() ?? "";
      const worktreeFolder = normalizeSshWorktreeFolder(worktreeFolderText);
      if (worktreeFolderText && !worktreeFolder) {
        return { errorMessage: intl.formatMessage({ id: "ssh.validation.worktreeFolder" }) };
      }

      return {
        target: {
          kind: "ssh",
          host: snapshot.host,
          port: snapshot.port ? Number(snapshot.port) : undefined,
          username: snapshot.username,
          ...(sshConfigAlias ? { sshConfigAlias } : {}),
          ...(snapshot.sshAuthMethod === "password" && snapshot.password
            ? { password: snapshot.password }
            : {}),
          ...(snapshot.sshAuthMethod === "privateKey" && snapshot.privateKeyPath
            ? { privateKeyPath: snapshot.privateKeyPath }
            : {}),
          ...(snapshot.sshAuthMethod === "privateKey" && snapshot.privateKeyPassphrase
            ? { privateKeyPassphrase: snapshot.privateKeyPassphrase }
            : {}),
          ...(jumpRoute.hops.length > 0 ? { jumpHosts: jumpRoute.hops } : {}),
          ...(worktreeFolder ? { worktreeFolder } : {}),
        },
      };
    case "docker":
      // Docker The running list may be incomplete due to detection failure or updating delays.
      // Manual input must be independent of the drop-down option, when submitted, priority is to use manual input, the empty value then falls back to the drop-out option.
      const dockerContainer =
        snapshot.manualDockerContainer?.trim() || snapshot.dockerContainer.trim();

      if (!dockerContainer) {
        return {
          errorMessage: intl.formatMessage({ id: "docker.validation.required" }),
        };
      }

      return {
        target: {
          kind: "docker",
          container: dockerContainer,
        },
      };
    case "wsl": {
      const wslUser = snapshot.wslUser?.trim();
      if (wslUser && !isValidWslUser(wslUser)) {
        return {
          errorMessage: intl.formatMessage({ id: "wsl.validation.invalidUser" }),
        };
      }
      return {
        target: {
          kind: "wsl",
          distro: snapshot.wslDistro || undefined,
          ...(wslUser ? { user: wslUser } : {}),
        },
      };
    }
    case "devcontainer": {
      const workspaceFolder = snapshot.devcontainerWorkspaceFolder?.trim() ?? "";
      if (
        !workspaceFolder ||
        !workspaceFolder.startsWith("/") ||
        workspaceFolder.includes("\0") ||
        /[\r\n]/u.test(workspaceFolder)
      ) {
        return {
          errorMessage: intl.formatMessage({ id: "devcontainer.validation.workspaceFolder" }),
        };
      }
      const executionHost = snapshot.devcontainerExecutionHost ?? "local";
      if (executionHost === "local") {
        return {
          target: {
            kind: "devcontainer",
            workspaceFolder,
          },
        };
      }
      const ssh = buildRemoteTarget(intl, { ...snapshot, kind: "ssh" });
      if (!ssh.target || ssh.target.kind !== "ssh") {
        return { errorMessage: ssh.errorMessage };
      }
      return {
        target: {
          kind: "devcontainer",
          workspaceFolder,
          sshTarget: ssh.target,
        },
      };
    }
  }
}

export function withDefaultRemoteResourcePackages(target: RemoteTarget): RemoteTarget {
  if (target.kind !== "ssh") {
    return target;
  }

  return {
    ...target,
    resourcePackages: {
      // The current branch retains only one Orvlet Agent, SSH The guidelines that allow users to manually select the resource package will produce meaningless breakthrough.
      // Unity is default active The old options of resource collection, historical re-linking entries, no longer affect the scope of deploying.
      selectedPackageIds: normalizeRemoteResourcePackageSelection(),
    },
  };
}
