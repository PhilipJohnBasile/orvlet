import type { IPlatformService, SshHostCommandResolution } from "@orvlet/shared";
import type { RemoteConnectionFormSnapshot } from "@/lib/remoteConnectionWizard.js";

/**
 * Applies the Host command of the SSH form (specs/ssh-remote-workspaces.md, "Host chosen by a
 * command"): the command runs once, and the host, port and user it names replace the form's for this
 * connection. A form without a command is returned unchanged.
 */
export async function resolveSnapshotHostCommand(
  snapshot: RemoteConnectionFormSnapshot,
  hostCommand: string,
  platform: Pick<IPlatformService, "resolveSshHostCommand"> | null | undefined,
): Promise<{ snapshot: RemoteConnectionFormSnapshot } | { error: string }> {
  const command = hostCommand.trim();
  if (snapshot.kind !== "ssh" || !command) return { snapshot };
  if (!platform?.resolveSshHostCommand) return { error: "needs-desktop" };
  const resolved: SshHostCommandResolution = await platform.resolveSshHostCommand({
    command,
    ...(snapshot.username.trim() ? { username: snapshot.username.trim() } : {}),
  });
  if (!resolved.ok) return { error: resolved.error };
  return {
    snapshot: {
      ...snapshot,
      host: resolved.host,
      port: String(resolved.port ?? 22),
      username: resolved.username,
      selectedSshConfigAlias: null,
    },
  };
}
