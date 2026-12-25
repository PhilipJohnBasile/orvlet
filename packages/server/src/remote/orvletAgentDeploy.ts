import {
  ORVLET_AGENT_RUNTIME,
  ORVLET_AGENT_PROVIDER,
  type RemoteResourcePackageId,
} from "@orvlet/shared";
import type { IRemoteBackend, RemoteEnvironment } from "@orvlet/server/remote/backend.js";
import {
  REMOTE_BASE,
  type DeployLoggers,
  type RemoteAssetDeployOptions,
  waitForClose,
} from "@orvlet/server/remote/deployShared.js";
import type { RemoteAssetInstaller } from "@orvlet/server/remote/remoteAssetInstaller.js";
import { buildWriteLiteralFileCommand } from "@orvlet/server/remote/posixShell.js";
import { deployDevelopmentOrvletAgentRuntime } from "@orvlet/server/remote/orvletAgentDevDeploy.js";
import {
  buildRemoteAgentBundleWrapper,
  isRemoteAgentBundleWrapperCurrent,
  REMOTE_AGENT_BUNDLE_NAME,
} from "@orvlet/server/remote/orvletAgentBundleWrapper.js";
import {
  deployRemoteAgentWrapper,
  isWslBackend,
} from "@orvlet/server/remote/orvletAgentWrapperDeploy.js";
import {
  buildRemoteAgentOfficialPluginDir,
  buildRemoteAgentOfficialPluginRequiredPaths,
  buildRemoteAgentOfficialPluginSourceRelativePath,
  REMOTE_AGENT_OFFICIAL_PLUGIN_REQUIRED_RELATIVE_PATHS,
} from "@orvlet/server/remote/orvletAgentOfficialPluginAssets.js";
import { repairLegacyRemoteOfficialPluginDirectoryPermissions } from "@orvlet/server/remote/orvletAgentOfficialPluginPermissionRepair.js";
import {
  checkRemoteAssetComponentIdentity,
  writeRemoteAssetComponentMeta,
} from "@orvlet/server/remote/remoteAssetLiveIdentity.js";

const REMOTE_AGENT_RUNTIME_BASE = `${REMOTE_BASE}/agents`;

export interface DeployOrvletAgentRuntimeOptions extends RemoteAssetDeployOptions {
  platformArch: string;
  installer: RemoteAssetInstaller;
  selectedResourcePackageIds?: RemoteResourcePackageId[];
  force?: boolean;
}

function isSelectedOrvletAgentComponent(
  componentId: string,
  selectedResourcePackageIds: readonly RemoteResourcePackageId[] | undefined,
): boolean {
  return (
    !selectedResourcePackageIds ||
    selectedResourcePackageIds.includes(componentId as RemoteResourcePackageId)
  );
}

async function shouldSkipOrvletAgentDeploy(params: {
  backend: IRemoteBackend;
  remoteBinaryPath: string;
  remoteBundlePath: string;
  runtimeResourceDir: string;
  expectedArtifactSha256: string | null;
  componentId: string;
  platformArch: string;
  force: boolean;
  missingOfficialPluginAssetPaths: string[];
  loggers: DeployLoggers;
}): Promise<boolean> {
  if (params.force) {
    return false;
  }

  if (!params.expectedArtifactSha256) {
    params.loggers.logWarn(
      `[remote-assets] upload required: component=${params.componentId} reason=manifest SHA unavailable`,
    );
    return false;
  }

  const identityDecision = await checkRemoteAssetComponentIdentity(params.backend, {
    componentId: params.componentId,
    platformArch: params.platformArch,
    expectedIdentity: { sha256: params.expectedArtifactSha256 },
  });
  if (identityDecision.shouldDeploy) {
    params.loggers.logWarn(
      `[remote-assets] upload required: component=${params.componentId} reason=${identityDecision.reason}`,
    );
    return false;
  }

  if (!(await params.backend.exists(params.remoteBinaryPath))) {
    params.loggers.logWarn(
      `[remote-assets] upload required: component=${params.componentId} reason=remote wrapper missing path=${params.remoteBinaryPath}`,
    );
    return false;
  }

  if (isWslBackend(params.backend)) {
    try {
      const remoteWrapper = await params.backend.readFile(params.remoteBinaryPath);
      if (!isRemoteAgentBundleWrapperCurrent(remoteWrapper, params.runtimeResourceDir)) {
        params.loggers.logWarn(
          `[remote-assets] upload required: component=${params.componentId} reason=wsl wrapper stale path=${params.remoteBinaryPath}`,
        );
        return false;
      }
    } catch {
      return false;
    }
  }

  // wrapper in, but orvlet.cjs Lack of cleaning (cleaning) / The remains of the old original binary system deploy) should also be reinstalled.
  if (!(await params.backend.exists(params.remoteBundlePath))) {
    params.loggers.logWarn(
      `[remote-assets] upload required: component=${params.componentId} reason=remote bundle missing path=${params.remoteBundlePath}`,
    );
    return false;
  }

  if (params.missingOfficialPluginAssetPaths.length > 0) {
    params.loggers.logWarn(
      `[remote-assets] upload required: component=${params.componentId} reason=official plugin assets missing paths=${params.missingOfficialPluginAssetPaths.join(",")}`,
    );
    return false;
  }

  params.loggers.log(
    `[orvlet-agent-deploy] ${ORVLET_AGENT_PROVIDER}: Products SHA ${params.expectedArtifactSha256} It is installed, jumped`,
  );
  return true;
}

async function findMissingRemoteOfficialPluginAssetPaths(
  backend: IRemoteBackend,
  remoteProviderDir: string,
): Promise<string[]> {
  const missingPaths: string[] = [];
  for (const remotePath of buildRemoteAgentOfficialPluginRequiredPaths(remoteProviderDir)) {
    if (!(await backend.exists(remotePath))) {
      missingPaths.push(remotePath);
    }
  }
  return missingPaths;
}

/**
 * deployed Orvlet Agent runtime to the remote machine.
 *
 * Production only manifest SHA Decide whether the product changes; the verbal version is not involved in the decision-making.
 */
export async function deployOrvletAgentRuntime(
  backend: IRemoteBackend,
  env: RemoteEnvironment,
  options: DeployOrvletAgentRuntimeOptions,
  loggers: DeployLoggers,
): Promise<void> {
  const provider = ORVLET_AGENT_PROVIDER;
  const runtime = ORVLET_AGENT_RUNTIME;
  const componentId = provider;
  if (!isSelectedOrvletAgentComponent(componentId, options.selectedResourcePackageIds)) {
    loggers.log(`[orvlet-agent-deploy] ${provider}: No resource package ${componentId}, Overcome the inspection and deployment`);
    return;
  }

  // binaryName indicated wrapper the name of the document can be executed (such as orvlet-agent / orvlet-agent.exe) —
  // A remote call node Execution orvlet.cjs The Shell script.
  const binaryName = runtime.resolveEntrySegments(env.platform).at(-1);
  if (!binaryName) {
    loggers.logWarn(`[orvlet-agent-deploy] ${provider}: Unable to analyze agent Name of the entrance, passing over the installation`);
    return;
  }

  const remoteProviderDir = `${REMOTE_AGENT_RUNTIME_BASE}/${runtime.bundledResourceDir}`;
  const remoteVersionFile = `${remoteProviderDir}/.version`;
  const remoteBinaryPath = `${remoteProviderDir}/${binaryName}`;
  const remoteBundlePath = `${remoteProviderDir}/${REMOTE_AGENT_BUNDLE_NAME}`;
  const remoteOfficialPluginDir = buildRemoteAgentOfficialPluginDir(remoteProviderDir);
  const missingOfficialPluginAssetPaths = await findMissingRemoteOfficialPluginAssetPaths(
    backend,
    remoteProviderDir,
  );

  if (
    await deployDevelopmentOrvletAgentRuntime(
      backend,
      {
        runtimeVersion: runtime.version,
        runtimeResourceDir: runtime.bundledResourceDir,
        remoteProviderDir,
        remoteVersionFile,
        remoteBinaryPath,
        force: Boolean(options.force),
      },
      loggers,
    )
  ) {
    return;
  }

  let expectedArtifactSha256: string | null = null;
  try {
    expectedArtifactSha256 =
      (await options.installer.resolveComponentSha256?.(componentId)) ?? null;
  } catch (error) {
    loggers.logWarn(
      `[orvlet-agent-deploy] ${provider}: to read manifest SHA Failure, will be reinstalled: ${String(error)}`,
    );
  }

  if (
    await shouldSkipOrvletAgentDeploy({
      backend,
      remoteBinaryPath,
      remoteBundlePath,
      runtimeResourceDir: runtime.bundledResourceDir,
      expectedArtifactSha256,
      componentId,
      platformArch: options.platformArch,
      force: Boolean(options.force),
      missingOfficialPluginAssetPaths,
      loggers,
    })
  ) {
    return;
  }

  loggers.log(`[orvlet-agent-deploy] ${provider}: Begin to deploy v${runtime.version}...`);
  const permissionRepairSucceeded = await repairLegacyRemoteOfficialPluginDirectoryPermissions({
    backend,
    loggers,
    remoteOfficialPluginDir,
  });
  const sharedBundleRelativePath = `${runtime.bundledResourceDir}/${REMOTE_AGENT_BUNDLE_NAME}`;
  const legacyBundleRelativePath = `${runtime.bundledResourceDir}/${options.platformArch}/${REMOTE_AGENT_BUNDLE_NAME}`;
  const sharedOfficialPluginRelativePath = buildRemoteAgentOfficialPluginSourceRelativePath({
    runtimeResourceDir: runtime.bundledResourceDir,
  });
  const legacyOfficialPluginRelativePath = buildRemoteAgentOfficialPluginSourceRelativePath({
    runtimeResourceDir: runtime.bundledResourceDir,
    platformArch: options.platformArch,
  });
  // Prefer the deduplicated platform-independent `orvlet/` directory; fall back to legacy
  // `orvlet/<platformArch>/` when deploying from an older release directory.
  const useLegacyPlatformLayout =
    Boolean(options.installer.tryResolveLocalPath) &&
    (await options.installer.tryResolveLocalPath!(sharedBundleRelativePath)) === null &&
    (await options.installer.tryResolveLocalPath!(legacyBundleRelativePath)) !== null;
  const installBundle = () =>
    options.installer.installFile({
      componentId,
      sourceRelativePath: useLegacyPlatformLayout
        ? legacyBundleRelativePath
        : sharedBundleRelativePath,
      remotePath: remoteBundlePath,
      executable: false,
    });
  const installOfficialPluginPackages = () =>
    options.installer.installDirectory({
      componentId,
      sourceRelativePath: useLegacyPlatformLayout
        ? legacyOfficialPluginRelativePath
        : sharedOfficialPluginRelativePath,
      remoteDir: remoteOfficialPluginDir,
      requiredRelativePaths: [...REMOTE_AGENT_OFFICIAL_PLUGIN_REQUIRED_RELATIVE_PATHS],
    });

  if (permissionRepairSucceeded) {
    // 1) The normal route keeps the original layout order, avoiding changes in health SSH / Docker / WSL The time of the word.
    await installBundle();
    // 2) Installed by agent bundle Published Official Plugin Source Resources, for Remote agent bootstrap seed builtin plugin.
    await installOfficialPluginPackages();
  } else {
    // 1) chmod First check when failing packages Can be replaced and avoided bundle Updated but old packages Remove the failure.
    await installOfficialPluginPackages();
    // 2) Once the packages are replaced, install the built orvlet.cjs (platform-independent; it is the agent component).
    await installBundle();
  }
  // 3) Writing wrapper (that is resolver Expected orvlet-agent), Distantly deployed node Execution orvlet.cjs.
  await deployRemoteAgentWrapper({
    backend,
    content: buildRemoteAgentBundleWrapper(runtime.bundledResourceDir),
    remoteWrapperPath: remoteBinaryPath,
  });

  const versionStream = await backend.exec(
    buildWriteLiteralFileCommand(remoteVersionFile, runtime.version),
  );
  await waitForClose(versionStream);
  if (expectedArtifactSha256) {
    // The agent version string may stay the same while the artifact content changes, so the manifest SHA is written
    // to the remote live marker; the next connection decides whether to redeploy from the actual artifact identity.
    await writeRemoteAssetComponentMeta(backend, {
      id: componentId,
      version: runtime.version,
      sha256: expectedArtifactSha256,
      platformArch: options.platformArch,
    });
  }
  loggers.log(`[orvlet-agent-deploy] ${provider}: Installation is completed v${runtime.version}`);
}
