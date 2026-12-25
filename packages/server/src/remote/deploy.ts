import {
  ORVLET_VERSION,
  formatLogPrefix,
  normalizeRemoteResourcePackageSelection,
  type RemoteResourcePackageId,
  type RemoteResourcePackageSelection,
} from "@orvlet/shared";
import type { IRemoteBackend, RemoteEnvironment } from "./backend.js";
import { deployOrvletAgentRuntime } from "./orvletAgentDeploy.js";
import {
  createNodeRuntimeBinaryResolver,
  decideNodeRuntimeDeploy,
  deployNodePtyPrebuilds,
  deployNodeRuntime,
  logDeployRequired,
} from "@orvlet/server/remote/remoteAssetDeployDecision.js";
import { REMOTE_BASE } from "@orvlet/server/remote/deployShared.js";
import {
  REMOTE_NODE_RUNTIME_MANIFEST,
  remoteNodeRuntimeComponentVersion,
  type RemoteNodeRuntimeManifest,
} from "@orvlet/server/remote/remoteNodeRuntimeManifest.js";
import { quotePosixPathArg } from "@orvlet/server/remote/posixShell.js";
import { checkServerBundleRequiredMarkers } from "@orvlet/server/remote/serverBundleDeployCheck.js";
import { deployRuntimeTools } from "@orvlet/server/remote/runtimeToolDeploy.js";
import { LocalUploadAssetInstaller } from "@orvlet/server/remote/remoteAssetInstaller.js";
import {
  readLocalRemoteAssetManifest,
  resolveRemoteAssetComponentSemanticVersion,
  selectRemoteAssetManifestComponent,
  type RemoteAssetManifest,
} from "@orvlet/server/remote/remoteAssetManifest.js";
import {
  checkRemoteAssetComponentIdentity,
  hasRemoteAssetComponentRefreshPending,
  markRemoteAssetComponentRefreshPending,
  writeRemoteAssetComponentMeta,
} from "@orvlet/server/remote/remoteAssetLiveIdentity.js";
import { assertSupportedRemoteEnvironment } from "@orvlet/server/remote/remotePlatformSupport.js";
import { acquireRemoteDeployLock } from "@orvlet/server/remote/remoteDeployLock.js";

const log = (...args: unknown[]) => console.log(formatLogPrefix("deploy", process.pid), ...args);
const logWarn = (...args: unknown[]) =>
  console.warn(formatLogPrefix("deploy", process.pid), ...args);
const SERVER_BUNDLE_COMPONENT_ID = "server-bundle";
const SERVER_BUNDLE_SOURCE_RELATIVE_PATH = "server/orvlet-server.cjs";

export type DeployLockMode = "remote" | "caller-serialized";

export interface DeployOptions {
  /** Cancel the current remote connection initialization and its own upload. */
  signal?: AbortSignal;
  /**
   * Local directory holding this app version's remote asset release, produced by
   * `pnpm prepare:remote-assets` or shipped in the packaged app's resources. Every component except
   * the Node.js runtime is uploaded from here over the backend connection.
   */
  localAssetReleaseDir?: string;
  /**
   * This computer's cache of the pinned Node.js runtimes for remote hosts
   * (specs/ssh-remote-workspaces.md, "Node.js runtime on demand"). When set and the local release
   * has no `node/<platform>/node`, the runtime is downloaded once into it and reused afterwards.
   */
  remoteNodeRuntimeCacheDir?: string;
  /** Replaces the official Node.js distribution URL (unpackaged runs and tests only). */
  remoteNodeRuntimeDistBaseUrl?: string;
  /**
   * Replaces the shipped pins; tests only. The Host never sets it (Main's `remoteAssets` message
   * has no such field).
   */
  remoteNodeRuntimeManifest?: RemoteNodeRuntimeManifest;
  /** Force deploy even if versions match */
  force?: boolean;
  /** Total timeout for waiting on the remote install-root deploy lock; default 120 seconds. */
  deployLockAcquireTimeoutMs?: number;
  /** Set the linear boundaries; defaults are guaranteed by the remote install-root lock. */
  deployLockMode?: DeployLockMode;
  /** Retired per-target package selection; the active package set is always deployed. */
  resourcePackages?: RemoteResourcePackageSelection;
}

/**
 * Deploy the orvlet server to the remote machine by uploading the Node.js runtime (local release or
 * this computer's runtime cache), server bundle, node-pty prebuild, agent bundle and runtime tools.
 *
 * Returns true if a deploy was performed, false if skipped (version matches).
 */
export async function deployServer(
  backend: IRemoteBackend,
  env: RemoteEnvironment,
  options?: DeployOptions,
): Promise<boolean> {
  const platformArch = `${env.platform}-${env.arch}`;
  assertSupportedRemoteEnvironment(env);
  const selectedResourcePackageIds = normalizeRemoteResourcePackageSelection();
  const shouldDeployResourcePackage = (packageId: RemoteResourcePackageId): boolean =>
    selectedResourcePackageIds.includes(packageId);
  const releaseDir = options?.localAssetReleaseDir?.trim() || null;
  let manifestPromise: Promise<RemoteAssetManifest | null> | null = null;
  const getManifest = (): Promise<RemoteAssetManifest | null> => {
    // Read once per deploy, after the lock is held, so the identity check and the upload agree.
    manifestPromise ??= releaseDir
      ? readLocalRemoteAssetManifest(releaseDir, ORVLET_VERSION, platformArch)
      : Promise.resolve(null);
    return manifestPromise;
  };
  const getComponentSha256 = async (componentId: string): Promise<string | null> =>
    selectRemoteAssetManifestComponent(await getManifest(), componentId)?.sha256 ?? null;
  const getComponentVersion = async (componentId: string): Promise<string | null> => {
    const version = selectRemoteAssetManifestComponent(await getManifest(), componentId)?.version;
    return version ? resolveRemoteAssetComponentSemanticVersion(version) : null;
  };
  const assetDeployOptions = {
    signal: options?.signal,
    releaseDir,
  };
  const installer = new LocalUploadAssetInstaller(
    backend,
    {
      ...assetDeployOptions,
      platformArch,
      resolveComponentSha256: getComponentSha256,
    },
    { log, logWarn },
  );

  const nodeRuntimeManifest = options?.remoteNodeRuntimeManifest ?? REMOTE_NODE_RUNTIME_MANIFEST;
  const nodeRuntimeExpectedVersion = remoteNodeRuntimeComponentVersion(nodeRuntimeManifest);
  // The runtime comes from the local release when it has one (a development checkout), otherwise
  // from this computer's verified cache, downloaded once on demand. Resolved at most once per deploy.
  const resolveNodeBinaryPath = createNodeRuntimeBinaryResolver({
    installer,
    platformArch,
    releaseDir,
    cacheDir: options?.remoteNodeRuntimeCacheDir,
    distBaseUrl: options?.remoteNodeRuntimeDistBaseUrl,
    manifest: nodeRuntimeManifest,
    signal: options?.signal,
    log,
  });
  const decideNodeRuntime = () =>
    decideNodeRuntimeDeploy(backend, {
      platformArch,
      force: Boolean(options?.force),
      expectedVersion: nodeRuntimeExpectedVersion,
    });

  log("local asset release:", releaseDir ?? "<none>");
  log("remote env:", platformArch);
  log("selected remote resource packages:", selectedResourcePackageIds.join(","));

  const deployWithDecision = async (
    serverDeployDecision: ServerDeployDecision,
    expectedServerBundleSha256: string | null,
  ): Promise<boolean> => {
    const hasPendingAppVersionRefresh = await hasRemoteAssetComponentRefreshPending(backend, {
      componentId: "orvlet",
      platformArch,
    });
    const shouldForceRefreshContentAddressedAssets =
      Boolean(options?.force) ||
      hasPendingAppVersionRefresh ||
      (serverDeployDecision.shouldDeploy && serverDeployDecision.appVersionChanged === true);

    if (shouldForceRefreshContentAddressedAssets) {
      // The server bundle is updated before the agent component. If a later step fails, the next connection sees a matching
      // server version, so the forced-upgrade state is persisted and keeps bypassing the SHA marker until the agent
      // component has successfully replaced its marker.
      await markRemoteAssetComponentRefreshPending(backend, {
        componentId: "orvlet",
        platformArch,
        appVersion: ORVLET_VERSION,
      });
    }

    // Check if deploy is needed
    if (!serverDeployDecision.shouldDeploy) {
      log("skipped — remote version matches");
      // A matching server version only proves node/orvlet-server.cjs can start, not that the packaged tools still exist.
      // The agent component follows the app/server version, but a cleaned wrapper/bundle or a changed development
      // bundle is still repaired by checking the files on disk.
      if (shouldDeployResourcePackage("node-pty")) {
        await deployNodePtyPrebuilds(
          backend,
          env,
          {
            ...assetDeployOptions,
            platformArch,
            onlyIfMissing: true,
            installer,
          },
          { log, logWarn },
        );
      }
      await deployOrvletAgentRuntime(
        backend,
        env,
        {
          ...assetDeployOptions,
          platformArch,
          installer,
          force: shouldForceRefreshContentAddressedAssets,
          selectedResourcePackageIds,
        },
        { log, logWarn },
      );
      await deployRuntimeTools(
        backend,
        env,
        {
          ...assetDeployOptions,
          platformArch,
          installer,
          selectedResourcePackageIds,
        },
        { log, logWarn },
      );
      return false;
    }

    // Fail before the first upload when this computer has no release for the remote platform, instead of
    // leaving a half-updated install root behind. The Node.js runtime is resolved (from the local
    // release, the cache or one download) inside deployNodeRuntime, before its upload.
    await installer.assertLocalFilesAvailable([SERVER_BUNDLE_SOURCE_RELATIVE_PATH]);
    await deployNodeRuntime(
      backend,
      {
        ...assetDeployOptions,
        platformArch,
        force: Boolean(options?.force),
        installer,
        expectedVersion: nodeRuntimeExpectedVersion,
        resolveBinaryPath: resolveNodeBinaryPath,
      },
      { log, logWarn },
    );

    logDeployRequired({
      loggers: { logWarn },
      componentId: SERVER_BUNDLE_COMPONENT_ID,
      reason: serverDeployDecision.reason,
    });
    await installer.installFile({
      componentId: SERVER_BUNDLE_COMPONENT_ID,
      sourceRelativePath: SERVER_BUNDLE_SOURCE_RELATIVE_PATH,
      remotePath: `${REMOTE_BASE}/orvlet-server.cjs`,
    });
    if (expectedServerBundleSha256) {
      // The same app version does not prove the same server bundle, so the local manifest SHA is recorded only
      // after a successful upload; a failed attempt never marks the old server as current.
      await writeRemoteAssetComponentMeta(backend, {
        id: SERVER_BUNDLE_COMPONENT_ID,
        sha256: expectedServerBundleSha256,
        platformArch,
      });
    }
    log("server install done");

    if (shouldDeployResourcePackage("node-pty")) {
      await deployNodePtyPrebuilds(
        backend,
        env,
        {
          ...assetDeployOptions,
          platformArch,
          force: Boolean(options?.force),
          onlyIfMissing: false,
          installer,
          expectedVersion: await getComponentVersion("node-pty"),
        },
        { log, logWarn },
      );
    }

    log("all uploads complete");

    // deployed Orvlet Agent runtime To the distance, the historical resource package choice has been ignored at the entrance unified.
    await deployOrvletAgentRuntime(
      backend,
      env,
      {
        ...assetDeployOptions,
        platformArch,
        installer,
        // An older app version may have overwritten the remote agent directory without updating its SHA marker. After an
        // app version change the marker may not match the actual bundle, so the marker is bypassed and the local release
        // is uploaded again; while the app version is unchanged the SHA check stays authoritative.
        force: shouldForceRefreshContentAddressedAssets,
        selectedResourcePackageIds,
      },
      { log, logWarn },
    );
    await deployRuntimeTools(
      backend,
      env,
      {
        ...assetDeployOptions,
        platformArch,
        installer,
        selectedResourcePackageIds,
      },
      { log, logWarn },
    );

    return true;
  };

  const deployUsingCurrentRemoteState = async (): Promise<boolean> => {
    const expectedServerBundleSha256 = await getComponentSha256(SERVER_BUNDLE_COMPONENT_ID);
    const decision = options?.force
      ? {
          shouldDeploy: true,
          reason: "force deploy requested",
        }
      : await checkServerDeployDecision(backend, {
          platformArch,
          expectedSha256: expectedServerBundleSha256,
        });
    return deployWithDecision(decision, expectedServerBundleSha256);
  };

  if (options?.deployLockMode === "caller-serialized") {
    // The table SSH The window level shared Host readiness Guaranteed the same target Only one implementation;
    // If it is created remote lock-holder, Long-term occupation for no additional mutual profit route SSH channel.
    // The model must be available single-flight The calling is clearly injected, WSL/Docker And other calls continue default remote lock.
    return deployUsingCurrentRemoteState();
  }

  const preLockDecision = options?.force
    ? { shouldDeploy: true as const, reason: "force deploy requested" }
    : await checkServerDeployDecision(backend, {
        platformArch,
        expectedSha256: null,
      });
  if (preLockDecision.shouldDeploy) {
    // A Node.js download can take a while; it happens before the install-root lock is taken so
    // other connections to this host are not kept waiting on it.
    if ((await decideNodeRuntime()).shouldDeploy) {
      await resolveNodeBinaryPath();
    }
    log(`waiting for install-root lock: ${preLockDecision.reason}`);
  }
  const deployLock = await acquireRemoteDeployLock(backend, {
    acquireTimeoutMs: options?.deployLockAcquireTimeoutMs,
  });
  let deployOutcome: { ok: true; value: boolean } | { ok: false; error: unknown };
  try {
    // within the process WSL single-flight cannot cover different Desktop/build/backend.
    // Obtaining Distance install-root lock This must be re-examined, and the waiter cannot duplicate the deployment directory based on outdated judgements.
    deployOutcome = {
      ok: true,
      value: await deployUsingCurrentRemoteState(),
    };
  } catch (error) {
    deployOutcome = { ok: false, error };
  }

  let releaseOutcome: { ok: true } | { ok: false; error: unknown };
  try {
    await deployLock.release();
    releaseOutcome = { ok: true };
  } catch (error) {
    releaseOutcome = { ok: false, error };
  }
  if (!deployOutcome.ok && !releaseOutcome.ok) {
    // finally Directly thrown release Errors will cover real deployment failure, and disruption can only see subsequent symptoms.
    // AggregateError At the same time retained deploy and release Two causes, and release deadline Guarantee there is a return.
    throw new AggregateError(
      [deployOutcome.error, releaseOutcome.error],
      "remote deployment and deploy-lock release both failed",
    );
  }
  if (!deployOutcome.ok) {
    throw deployOutcome.error;
  }
  if (!releaseOutcome.ok) {
    throw releaseOutcome.error;
  }
  return deployOutcome.value;
}

type ServerDeployDecision =
  | { shouldDeploy: false }
  | {
      shouldDeploy: true;
      reason: string;
      appVersionChanged?: boolean;
    };

async function checkServerDeployDecision(
  backend: IRemoteBackend,
  options: {
    platformArch: string;
    expectedSha256: string | null;
  },
): Promise<ServerDeployDecision> {
  try {
    log("checking if deploy needed...");
    const nodePath = `${REMOTE_BASE}/node`;
    const exists = await backend.exists(nodePath);
    log("remote node exists:", exists);
    if (!exists) {
      return {
        shouldDeploy: true,
        reason: `remote file missing path=${nodePath}`,
      };
    }

    const serverPath = `${REMOTE_BASE}/orvlet-server.cjs`;
    const serverExists = await backend.exists(serverPath);
    log("remote server exists:", serverExists);
    if (!serverExists) {
      return {
        shouldDeploy: true,
        reason: `remote file missing path=${serverPath}`,
      };
    }

    // Check version
    log("checking remote version...");
    const stream = await backend.exec(
      `${quotePosixPathArg(nodePath)} ${quotePosixPathArg(serverPath)} --version`,
    );
    const version = (await collectStdout(stream)).trim();
    log("remote version:", JSON.stringify(version), "local:", ORVLET_VERSION);
    if (version !== ORVLET_VERSION) {
      return {
        shouldDeploy: true,
        reason: `remote server version mismatch remote=${version} expected=${ORVLET_VERSION}`,
        appVersionChanged: true,
      };
    }
    const requiredFeatureDecision = await checkServerBundleRequiredMarkers(
      backend,
      nodePath,
      serverPath,
    );
    if (requiredFeatureDecision.shouldDeploy) {
      return requiredFeatureDecision;
    }
    if (options.expectedSha256) {
      const identityDecision = await checkRemoteAssetComponentIdentity(backend, {
        componentId: SERVER_BUNDLE_COMPONENT_ID,
        platformArch: options.platformArch,
        expectedIdentity: { sha256: options.expectedSha256 },
      });
      if (identityDecision.shouldDeploy) {
        return identityDecision;
      }
    }
    return { shouldDeploy: false };
  } catch (err) {
    log("checkServerDeployDecision error (will deploy):", err);
    return {
      shouldDeploy: true,
      reason: `remote deploy check failed: ${String(err)}`,
    };
  }
}

function collectStdout(stream: import("./backend.js").StdioStream): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    stream.stdout.on("data", (chunk: Buffer) => {
      data += chunk.toString();
    });
    stream.onClose(() => resolve(data));
  });
}
