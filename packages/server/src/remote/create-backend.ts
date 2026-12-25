import type { RemoteTarget } from "@orvlet/shared";
import type { IRemoteBackend } from "./backend.js";
import { readSshPrivateKey, type SshEndpoint } from "./sshConnection.js";
import type { SshHostKeyCheckOptions } from "./sshHostKeyVerification.js";
import { DevContainerBackend } from "./devcontainer-backend.js";
import { LocalHostBackend } from "./local-host-backend.js";

export interface CreateRemoteBackendOptions {
  /** Overrides for host key verification (tests use their own known_hosts files). */
  hostKeys?: Omit<SshHostKeyCheckOptions, "confirmedHostKeys">;
  signal?: AbortSignal;
}

export async function createRemoteBackend(
  target: RemoteTarget,
  options: CreateRemoteBackendOptions = {},
): Promise<IRemoteBackend> {
  switch (target.kind) {
    case "ssh": {
      const { SSHBackend } = await import("./ssh-backend.js");
      const privateKey = await readSshPrivateKey(target.privateKeyPath);
      // Hops use their own key when given, else the target's key; the SSH agent is offered as usual.
      const jumpHosts: SshEndpoint[] = [];
      for (const hop of target.jumpHosts ?? []) {
        const hopKey = (await readSshPrivateKey(hop.privateKeyPath)) ?? privateKey;
        jumpHosts.push({
          host: hop.host,
          port: hop.port,
          username: hop.username,
          ...(hopKey ? { privateKey: hopKey } : {}),
          ...(hopKey && !hop.privateKeyPath && target.privateKeyPassphrase
            ? { passphrase: target.privateKeyPassphrase }
            : {}),
        });
      }

      return new SSHBackend({
        host: target.host,
        port: target.port,
        username: target.username,
        password: target.password,
        privateKeyPath: target.privateKeyPath,
        privateKeyPassphrase: target.privateKeyPassphrase,
        privateKey,
        jumpHosts,
        hostKeys: { ...options.hostKeys, confirmedHostKeys: target.confirmedHostKeys ?? [] },
      });
    }
    case "wsl": {
      const { WSLBackend } = await import("./wsl-backend.js");
      return new WSLBackend(target);
    }
    case "docker": {
      const { DockerBackend } = await import("./docker-backend.js");
      return new DockerBackend(target);
    }
    case "devcontainer": {
      const host = target.sshTarget
        ? await createRemoteBackend(target.sshTarget, options)
        : new LocalHostBackend();
      const sshTarget = target.sshTarget;
      try {
        return await DevContainerBackend.start({
          host,
          workspaceFolder: target.workspaceFolder,
          signal: options.signal,
          hostIdentity: sshTarget
            ? {
                kind: "ssh",
                sshTarget: {
                  host: sshTarget.host,
                  port: sshTarget.port,
                  username: sshTarget.username,
                  sshConfigAlias: sshTarget.sshConfigAlias,
                  jumpHosts: sshTarget.jumpHosts,
                },
              }
            : { kind: "local" },
        });
      } catch (error) {
        host.dispose();
        throw error;
      }
    }
  }
}
