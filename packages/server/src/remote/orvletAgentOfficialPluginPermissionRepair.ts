import { ORVLET_AGENT_PROVIDER } from "@orvlet/shared";
import type { IRemoteBackend } from "@orvlet/server/remote/backend.js";
import { type DeployLoggers, waitForClose } from "@orvlet/server/remote/deployShared.js";
import { quotePosixPathArg } from "@orvlet/server/remote/posixShell.js";

export async function repairLegacyRemoteOfficialPluginDirectoryPermissions(params: {
  backend: IRemoteBackend;
  loggers: DeployLoggers;
  remoteOfficialPluginDir: string;
}): Promise<boolean> {
  // Old versions repacked with tar on Windows would write the directory mode as 0666; after applying umask on top it
  // becomes non-traversable 0644. When upgrading from 3.3.3 to 3.3.4, the files may be intact, but changed versions still require replacing the packages,
  // So the authorization repair must be tied to the deployment path of "will be replaced" packages, rather than to the growth of the healthy remote cross path.
  // IRemoteBackend.exists only checks remote files; the SSH/Docker implementations use test -f,
  // Therefore, the directory existence check and chmod must run in order in the same remote shell.
  params.loggers.logWarn(
    `[orvlet-agent-deploy] ${ORVLET_AGENT_PROVIDER}: Check and repair the old builtin plugin Authorization of catalogue ${params.remoteOfficialPluginDir}`,
  );
  const quotedRemoteOfficialPluginDir = quotePosixPathArg(params.remoteOfficialPluginDir);
  const stream = await params.backend.exec(
    `if [ -d ${quotedRemoteOfficialPluginDir} ]; then command chmod -R u+rwX ${quotedRemoteOfficialPluginDir}; fi`,
  );
  try {
    await waitForClose(stream);
    return true;
  } catch (error) {
    // chmod Only old WSL Pre-reparation of the bad authority directory, real implementation success should be followed by packages replacing the decision.
    // Some of SSH / Docker to load or ACL The environment can refuse chmod, but rm/tar The replacement route is still successful.
    params.loggers.logWarn(
      `[orvlet-agent-deploy] ${ORVLET_AGENT_PROVIDER}: Repair the old builtin plugin Catalogues permissions failed and continue to try to replace packages: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}
