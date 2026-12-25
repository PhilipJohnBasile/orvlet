import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, posix } from "node:path";
import type { IRemoteBackend } from "@orvlet/server/remote/backend.js";
import {
  buildRemoteExecutableReplaceCommand,
  buildRemoteMoveCommand,
  createMissingRemoteAssetError,
  fileExists,
  type DeployLoggers,
  type RemoteAssetDeployOptions,
  waitForClose,
} from "@orvlet/server/remote/deployShared.js";
import { quotePosixPathArg, quotePosixShellArg } from "@orvlet/server/remote/posixShell.js";
import { createTarGzArchive } from "@orvlet/server/remote/localTarGz.js";

/**
 * Installs remote workspace components by uploading files from the local release directory over
 * the backend's own connection (SFTP for SSH, the WSL/Docker file copy). The remote host is never
 * asked to fetch anything; the only local download is the pinned Node.js runtime, made by
 * `remoteNodeRuntimeCache.ts` before it is handed to `installFile` (specs/ssh-remote-workspaces.md).
 */
export interface RemoteAssetInstaller {
  resolveComponentSha256?(componentId: string): Promise<string | null>;
  tryResolveLocalPath?(
    sourceRelativePath: string,
    requiredReleasePaths?: readonly string[],
  ): Promise<string | null>;
  installFile(params: {
    componentId: string;
    sourceRelativePath: string;
    /** A file outside the release (the cached Node.js runtime); replaces sourceRelativePath. */
    sourceAbsolutePath?: string;
    remotePath: string;
    executable?: boolean;
  }): Promise<void>;
  installDirectory(params: {
    componentId: string;
    sourceRelativePath: string;
    remoteDir: string;
    requiredRelativePaths?: string[];
  }): Promise<void>;
}

function throwIfRemoteAssetInstallAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return;
  }
  if (signal.reason instanceof Error) {
    throw signal.reason;
  }
  const error = new Error("Remote asset installation canceled");
  error.name = "AbortError";
  throw error;
}

function buildStaleRemoteStagingCleanupCommand(parentDir: string, patterns: string[]): string {
  const quotedParentDir = quotePosixPathArg(parentDir);
  const candidateExpressions = patterns.map((pattern) => {
    const literalPrefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
    return `${quotedParentDir}/${quotePosixShellArg(literalPrefix)}*`;
  });
  return [
    `for candidate in ${candidateExpressions.join(" ")}; do`,
    'test -e "$candidate" || continue',
    // SSH Canceling will release the old first backend, You can no longer use the old evidence immediately cleanup.
    // The new connection only recycled more 24 The Hour Orvlet owner staging, Avoid the current mistake owner or active implementation during normal time.
    'find "$candidate" -prune -mtime +0 -exec rm -rf {} + 2>/dev/null || true',
    "done",
  ].join("\n");
}

export class LocalUploadAssetInstaller implements RemoteAssetInstaller {
  constructor(
    private readonly backend: IRemoteBackend,
    private readonly options: RemoteAssetDeployOptions & {
      platformArch: string;
      resolveComponentSha256?: (componentId: string) => Promise<string | null>;
    },
    private readonly loggers: DeployLoggers,
  ) {}

  async resolveComponentSha256(componentId: string): Promise<string | null> {
    return (await this.options.resolveComponentSha256?.(componentId)) ?? null;
  }

  /** Returns the absolute local path when the release contains it, otherwise null. */
  async tryResolveLocalPath(
    sourceRelativePath: string,
    requiredReleasePaths?: readonly string[],
  ): Promise<string | null> {
    const releaseDir = this.options.releaseDir?.trim();
    if (!releaseDir) {
      return null;
    }
    const localPath = join(releaseDir, sourceRelativePath);
    if (!(await fileExists(localPath))) {
      return null;
    }
    const missingRequiredPaths = await findMissingLocalRequiredReleasePaths(
      releaseDir,
      requiredReleasePaths,
    );
    if (missingRequiredPaths.length > 0) {
      this.loggers.logWarn(
        `[remote-assets] local release asset incomplete: source=${localPath} missing=${missingRequiredPaths.join(",")}`,
      );
      return null;
    }
    return localPath;
  }

  /** Fails with an actionable error, before any upload, when a release file is missing locally. */
  async assertLocalFilesAvailable(sourceRelativePaths: readonly string[]): Promise<void> {
    const releaseDir = this.options.releaseDir?.trim();
    const missingPaths: string[] = [];
    for (const sourceRelativePath of sourceRelativePaths) {
      if (!releaseDir || !(await fileExists(join(releaseDir, sourceRelativePath)))) {
        missingPaths.push(releaseDir ? join(releaseDir, sourceRelativePath) : sourceRelativePath);
      }
    }
    if (missingPaths.length > 0) {
      throw createMissingRemoteAssetError(this.options.platformArch, releaseDir, missingPaths);
    }
  }

  private async resolveLocalPath(
    sourceRelativePath: string,
    requiredReleasePaths?: readonly string[],
  ): Promise<string> {
    const localPath = await this.tryResolveLocalPath(sourceRelativePath, requiredReleasePaths);
    if (localPath) {
      return localPath;
    }
    const releaseDir = this.options.releaseDir?.trim();
    const missingPaths = releaseDir
      ? [join(releaseDir, sourceRelativePath), ...(requiredReleasePaths ?? []).map((path) => join(releaseDir, path))]
      : [sourceRelativePath];
    throw createMissingRemoteAssetError(this.options.platformArch, releaseDir, missingPaths);
  }

  async installFile(params: {
    componentId: string;
    sourceRelativePath: string;
    sourceAbsolutePath?: string;
    remotePath: string;
    executable?: boolean;
  }): Promise<void> {
    throwIfRemoteAssetInstallAborted(this.options.signal);
    const localPath = params.sourceAbsolutePath ?? (await this.resolveLocalPath(params.sourceRelativePath));
    // Resolving the local file is asynchronous; a cancellation during it must not be followed by remote staging writes.
    throwIfRemoteAssetInstallAborted(this.options.signal);
    // Many of Desktop Examples or cross-window connections may be deployed simultaneously to the same distro/user.
    // fixed `.new` They cover each other staging The document, the only owner Route guarantees failure cleaning and end rename Not to write.
    const tempRemotePath = `${params.remotePath}.new-${Date.now()}-${randomUUID()}`;
    this.loggers.log(
      `[remote-assets] uploading ${params.sourceRelativePath} to ${params.remotePath}`,
    );
    const remoteParentDir = posix.dirname(params.remotePath);
    const cleanupRemoteStaging = async (): Promise<void> => {
      try {
        const cleanupStream = await this.backend.exec(`rm -f ${quotePosixPathArg(tempRemotePath)}`);
        await waitForClose(cleanupStream);
      } catch (error) {
        this.loggers.logWarn(
          `[remote-assets] failed to clean owned file staging ${tempRemotePath}: ${String(error)}`,
        );
      }
    };

    try {
      const prepareCommands = [
        ...(this.options.signal
          ? [
              buildStaleRemoteStagingCleanupCommand(remoteParentDir, [
                `${posix.basename(params.remotePath)}.new-*`,
              ]),
            ]
          : []),
        `mkdir -p ${quotePosixPathArg(remoteParentDir)}`,
      ];
      const mkdirStream = await this.backend.exec(prepareCommands.join("\n"));
      await waitForClose(mkdirStream);
      await this.backend.upload(localPath, tempRemotePath, {
        signal: this.options.signal,
      });
      throwIfRemoteAssetInstallAborted(this.options.signal);
      const stream = await this.backend.exec(
        params.executable
          ? buildRemoteExecutableReplaceCommand(tempRemotePath, params.remotePath)
          : buildRemoteMoveCommand(tempRemotePath, params.remotePath),
      );
      await waitForClose(stream);
    } catch (error) {
      // Replacement failure must be cleaned owner of `.new-*` Documents or otherwise
      // Docker non- root The scene will take chmod The Failed Host owner The document remains long in the distance.
      // The cancellation route may have been released backend, Not to use the old evidence again cleanup; by followed janitor and recycling.
      if (!this.options.signal?.aborted) {
        await cleanupRemoteStaging();
      }
      throw error;
    }
  }

  async installDirectory(params: {
    componentId: string;
    sourceRelativePath: string;
    remoteDir: string;
    requiredRelativePaths?: string[];
  }): Promise<void> {
    throwIfRemoteAssetInstallAborted(this.options.signal);
    const localPath = await this.resolveLocalPath(
      params.sourceRelativePath,
      buildRequiredReleasePaths(params.sourceRelativePath, params.requiredRelativePaths),
    );
    const localTarPath = join(
      tmpdir(),
      `orvlet-remote-${params.componentId}-${Date.now()}-${randomUUID()}.tar.gz`,
    );
    await createTarGzArchive(localTarPath, [
      { sourcePath: localPath, archivePath: basename(localPath) },
    ]);

    const ownerSuffix = `${Date.now()}-${randomUUID()}`;
    // The catalogue has been reused `<remoteDir>.tar.gz`, The combined installation will cover each other in the compression package,
    // Even dispress half-written files to the final directory. archive/extract All with owner, Only cleanse yourself when failing staging.
    const remoteTarPath = `${params.remoteDir}.tar.gz-${ownerSuffix}`;
    const remoteExtractDir = `${params.remoteDir}.extract-${ownerSuffix}`;
    const extractedSourceDir = `${remoteExtractDir}/${basename(localPath)}`;
    const cleanupRemoteStaging = async (): Promise<void> => {
      try {
        const cleanupStream = await this.backend.exec(
          `rm -f ${quotePosixPathArg(remoteTarPath)} && rm -rf ${quotePosixPathArg(remoteExtractDir)}`,
        );
        await waitForClose(cleanupStream);
      } catch (error) {
        this.loggers.logWarn(
          `[remote-assets] failed to clean owned directory staging ${ownerSuffix}: ${String(error)}`,
        );
      }
    };

    try {
      // Local archives do not share a remote life cycle; re-check after archive is completed, prohibited to create a remote after cancellation staging.
      throwIfRemoteAssetInstallAborted(this.options.signal);
      this.loggers.log(
        `[remote-assets] uploading ${params.sourceRelativePath} to ${params.remoteDir}`,
      );
      const remoteParentDir = posix.dirname(params.remoteDir);
      const remoteDirName = posix.basename(params.remoteDir);
      const prepareCommands = [
        ...(this.options.signal
          ? [
              buildStaleRemoteStagingCleanupCommand(remoteParentDir, [
                `${remoteDirName}.tar.gz-*`,
                `${remoteDirName}.extract-*`,
              ]),
            ]
          : []),
        `mkdir -p ${quotePosixPathArg(remoteParentDir)}`,
      ];
      const mkdirStream = await this.backend.exec(prepareCommands.join("\n"));
      await waitForClose(mkdirStream);
      await this.backend.upload(localTarPath, remoteTarPath, {
        signal: this.options.signal,
      });
      throwIfRemoteAssetInstallAborted(this.options.signal);
      const stream = await this.backend.exec(
        [
          "set -eu",
          `cleanup_staging() { rm -f ${quotePosixPathArg(remoteTarPath)}; rm -rf ${quotePosixPathArg(remoteExtractDir)}; }`,
          "trap cleanup_staging EXIT HUP INT TERM",
          `rm -rf ${quotePosixPathArg(remoteExtractDir)}`,
          `mkdir -p ${quotePosixPathArg(remoteExtractDir)} ${quotePosixPathArg(posix.dirname(params.remoteDir))}`,
          `tar -xzf ${quotePosixPathArg(remoteTarPath)} -C ${quotePosixPathArg(remoteExtractDir)}`,
          `test -d ${quotePosixPathArg(extractedSourceDir)}`,
          `rm -rf ${quotePosixPathArg(params.remoteDir)}`,
          buildRemoteMoveCommand(extractedSourceDir, params.remoteDir),
          "cleanup_staging",
          "trap - EXIT HUP INT TERM",
        ].join("\n"),
      );
      await waitForClose(stream);
    } catch (error) {
      // Connection cancellation will be released first SSH backend; If it remains the same backend clean up staging,
      // SSH Implementation can be re-connected with the old proof. cancellation path only remains unique owner staging, No longer touch the official directory.
      if (!this.options.signal?.aborted) {
        await cleanupRemoteStaging();
      }
      throw error;
    } finally {
      try {
        unlinkSync(localTarPath);
      } catch {
        // Ignoring the temporary document cleaning failure, the implementation results should not be affected by local cleaning.
      }
    }
  }
}

function buildRequiredReleasePaths(
  sourceRelativePath: string,
  requiredRelativePaths: readonly string[] | undefined,
): string[] {
  const sourcePath = sourceRelativePath.replace(/^\/+|\/+$/gu, "");
  if (!sourcePath) {
    return [];
  }

  const paths = [sourcePath];
  for (const requiredRelativePath of requiredRelativePaths ?? []) {
    const normalizedRequiredPath = requiredRelativePath.replace(/^\/+|\/+$/gu, "");
    if (normalizedRequiredPath) {
      paths.push(posix.join(sourcePath, normalizedRequiredPath));
    }
  }
  return paths;
}

async function findMissingLocalRequiredReleasePaths(
  releaseDir: string,
  requiredReleasePaths: readonly string[] | undefined,
): Promise<string[]> {
  const missingPaths: string[] = [];
  for (const requiredReleasePath of requiredReleasePaths ?? []) {
    const absolutePath = join(releaseDir, requiredReleasePath);
    if (!(await fileExists(absolutePath))) {
      missingPaths.push(absolutePath);
    }
  }
  return missingPaths;
}
