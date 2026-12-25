import type { IRemoteBackend, RemoteEnvironment } from "@orvlet/server/remote/backend.js";
import {
  REMOTE_BASE,
  createMissingRemoteAssetError,
  type DeployLoggers,
  type RemoteAssetDeployOptions,
} from "@orvlet/server/remote/deployShared.js";
import { ensureRemoteNodeRuntime } from "@orvlet/server/remote/remoteNodeRuntimeCache.js";
import type { RemoteNodeRuntimeManifest } from "@orvlet/server/remote/remoteNodeRuntimeManifest.js";
import {
  readRemoteAssetComponentMeta,
  writeRemoteAssetComponentMeta,
} from "@orvlet/server/remote/remoteAssetLiveIdentity.js";
import { resolveRemoteAssetComponentSemanticVersion } from "@orvlet/server/remote/remoteAssetManifest.js";
import type { LocalUploadAssetInstaller } from "@orvlet/server/remote/remoteAssetInstaller.js";

const REMOTE_NODE_PTY_PATH = `${REMOTE_BASE}/build/Release/pty.node`;
const REMOTE_NODE_PTY_SPAWN_HELPER_PATH = `${REMOTE_BASE}/build/Release/spawn-helper`;

interface DeployNodePtyPrebuildOptions extends RemoteAssetDeployOptions {
  platformArch: string;
  force?: boolean;
  onlyIfMissing: boolean;
  installer: LocalUploadAssetInstaller;
  expectedVersion?: string | null;
}

interface DeployNodeRuntimeOptions extends RemoteAssetDeployOptions {
  platformArch: string;
  force?: boolean;
  installer: LocalUploadAssetInstaller;
  expectedVersion?: string | null;
  /** Absolute path of the Node.js binary to upload (local release copy or the verified cache). */
  resolveBinaryPath: () => Promise<string>;
}

export interface NodeRuntimeDeployDecisionOptions {
  platformArch: string;
  force?: boolean;
  expectedVersion?: string | null;
}

type DeployDecision = { shouldDeploy: false } | { shouldDeploy: true; reason: string };

export async function deployNodeRuntime(
  backend: IRemoteBackend,
  options: DeployNodeRuntimeOptions,
  loggers: DeployLoggers,
): Promise<void> {
  const { platformArch, installer } = options;
  const remotePath = REMOTE_NODE_PATH;
  const expectedVersion = normalizeDeployExpectedVersion(options.expectedVersion);
  const decision = await decideNodeRuntimeDeploy(backend, options);
  if (!decision.shouldDeploy) {
    loggers.log("node runtime already matches, skip");
    return;
  }

  logDeployRequired({
    loggers,
    componentId: "node-runtime",
    reason: decision.reason,
  });
  await installer.installFile({
    componentId: "node-runtime",
    sourceRelativePath: `node/${platformArch}/node`,
    sourceAbsolutePath: await options.resolveBinaryPath(),
    remotePath,
    executable: true,
  });
  await writeRemoteAssetComponentMeta(backend, {
    id: "node-runtime",
    version: expectedVersion ?? "unknown",
    platformArch,
  });
  loggers.log("node install done");
}

const REMOTE_NODE_PATH = `${REMOTE_BASE}/node`;

/**
 * The Node.js binary to upload: the local release's `node/<platform>/node` when present (a
 * development checkout), otherwise the pinned runtime from this computer's cache, downloaded once on
 * demand (specs/ssh-remote-workspaces.md, "Node.js runtime on demand"). Memoized per deploy.
 */
export function createNodeRuntimeBinaryResolver(options: {
  installer: LocalUploadAssetInstaller;
  platformArch: string;
  releaseDir: string | null;
  cacheDir?: string;
  distBaseUrl?: string;
  manifest: RemoteNodeRuntimeManifest;
  signal?: AbortSignal;
  log: (...args: unknown[]) => void;
}): () => Promise<string> {
  const relativePath = `node/${options.platformArch}/node`;
  let resolved: Promise<string> | null = null;
  return () => {
    resolved ??= (async () => {
      const localPath = await options.installer.tryResolveLocalPath(relativePath);
      if (localPath) {
        options.log("node runtime from the local release:", localPath);
        return localPath;
      }
      const cacheDir = options.cacheDir?.trim();
      if (!cacheDir) {
        throw createMissingRemoteAssetError(options.platformArch, options.releaseDir, [
          options.releaseDir ? `${options.releaseDir}/${relativePath}` : relativePath,
        ]);
      }
      const runtime = await ensureRemoteNodeRuntime({
        platformArch: options.platformArch,
        cacheDir,
        manifest: options.manifest,
        distBaseUrl: options.distBaseUrl,
        signal: options.signal,
        log: (message) => options.log(message),
      });
      return runtime.binaryPath;
    })();
    return resolved;
  };
}

/** Whether the remote host's Node.js runtime must be (re)uploaded; reads remote state only. */
export async function decideNodeRuntimeDeploy(
  backend: IRemoteBackend,
  options: NodeRuntimeDeployDecisionOptions,
): Promise<DeployDecision> {
  return shouldDeployVersionedComponent(backend, {
    componentId: "node-runtime",
    platformArch: options.platformArch,
    remotePath: REMOTE_NODE_PATH,
    expectedVersion: normalizeDeployExpectedVersion(options.expectedVersion),
    force: options.force,
    fallbackDeployWhenVersionUnknown: true,
  });
}

function normalizeDeployExpectedVersion(version: string | null | undefined): string | null {
  return version ? resolveRemoteAssetComponentSemanticVersion(version) : null;
}

export async function deployNodePtyPrebuilds(
  backend: IRemoteBackend,
  env: RemoteEnvironment,
  options: DeployNodePtyPrebuildOptions,
  loggers: DeployLoggers,
): Promise<void> {
  const { platformArch, onlyIfMissing, installer } = options;
  const expectedVersion = normalizeDeployExpectedVersion(options.expectedVersion);
  const decision = await shouldDeployVersionedComponent(backend, {
    componentId: "node-pty",
    platformArch,
    remotePath: REMOTE_NODE_PTY_PATH,
    expectedVersion,
    force: options.force,
    fallbackDeployWhenVersionUnknown: !onlyIfMissing,
  });
  if (decision.shouldDeploy) {
    const sourceRelativePath = `node-pty/${platformArch}/pty.node`;
    if (!(await installer.tryResolveLocalPath(sourceRelativePath))) {
      loggers.logWarn(`WARNING: no node-pty prebuild for ${platformArch}. Terminal will not work.`);
      loggers.logWarn("Run `pnpm prepare:remote-assets` to prepare the local remote asset release.");
    } else {
      logDeployRequired({
        loggers,
        componentId: "node-pty",
        reason: decision.reason,
      });
      loggers.log("installing node-pty prebuild...");
      await installer.installFile({
        componentId: "node-pty",
        sourceRelativePath,
        remotePath: REMOTE_NODE_PTY_PATH,
      });
      await writeRemoteAssetComponentMeta(backend, {
        id: "node-pty",
        version: expectedVersion ?? "unknown",
        platformArch,
      });
      loggers.log("node-pty install done");
    }
  } else {
    loggers.log("node-pty prebuild already exists, skip");
  }

  if (env.platform !== "darwin") {
    return;
  }

  const shouldUploadSpawnHelper =
    decision.shouldDeploy || !(await backend.exists(REMOTE_NODE_PTY_SPAWN_HELPER_PATH));
  if (shouldUploadSpawnHelper) {
    const sourceRelativePath = `node-pty/${platformArch}/spawn-helper`;
    if (!(await installer.tryResolveLocalPath(sourceRelativePath))) {
      loggers.logWarn(
        `WARNING: no node-pty spawn-helper for ${platformArch}. Terminal may fail to start.`,
      );
      loggers.logWarn("Run `pnpm prepare:remote-assets` to prepare the local remote asset release.");
      return;
    }

    loggers.log("installing node-pty spawn-helper...");
    if (!decision.shouldDeploy) {
      logDeployRequired({
        loggers,
        componentId: "node-pty",
        reason: `remote file missing path=${REMOTE_NODE_PTY_SPAWN_HELPER_PATH}`,
      });
    }
    await installer.installFile({
      componentId: "node-pty",
      sourceRelativePath,
      remotePath: REMOTE_NODE_PTY_SPAWN_HELPER_PATH,
      executable: true,
    });
    loggers.log("node-pty spawn-helper install done");
  } else {
    loggers.log("node-pty spawn-helper already exists, skip");
  }
}

async function shouldDeployVersionedComponent(
  backend: IRemoteBackend,
  options: {
    componentId: string;
    platformArch: string;
    remotePath: string;
    expectedVersion?: string | null;
    force?: boolean;
    fallbackDeployWhenVersionUnknown: boolean;
  },
): Promise<DeployDecision> {
  if (options.force) {
    return { shouldDeploy: true, reason: "force deploy requested" };
  }

  if (!(await backend.exists(options.remotePath))) {
    return {
      shouldDeploy: true,
      reason: `remote file missing path=${options.remotePath}`,
    };
  }

  if (!options.expectedVersion) {
    return options.fallbackDeployWhenVersionUnknown
      ? {
          shouldDeploy: true,
          reason: "component version unavailable, using legacy full deploy",
        }
      : { shouldDeploy: false };
  }

  const remoteMeta = await readRemoteAssetComponentMeta(backend, options.componentId);
  if (!remoteMeta) {
    return {
      shouldDeploy: true,
      reason: `remote component meta missing expected=${options.expectedVersion}`,
    };
  }
  if (remoteMeta.id !== options.componentId) {
    return {
      shouldDeploy: true,
      reason: `remote component id mismatch remote=${remoteMeta.id} expected=${options.componentId}`,
    };
  }
  if (remoteMeta.platformArch !== options.platformArch) {
    return {
      shouldDeploy: true,
      reason: `remote platform mismatch remote=${remoteMeta.platformArch} expected=${options.platformArch}`,
    };
  }
  if (
    normalizeDeployExpectedVersion(remoteMeta.version) !==
    normalizeDeployExpectedVersion(options.expectedVersion)
  ) {
    return {
      shouldDeploy: true,
      reason: `remote version mismatch remote=${remoteMeta.version} expected=${options.expectedVersion}`,
    };
  }

  return { shouldDeploy: false };
}

export function logDeployRequired(options: {
  loggers: Pick<DeployLoggers, "logWarn">;
  componentId: string;
  reason: string;
}): void {
  options.loggers.logWarn(
    `[remote-assets] upload required: component=${options.componentId} reason=${options.reason}`,
  );
}
