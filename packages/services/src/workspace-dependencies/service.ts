import { randomUUID } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  IWorkspaceDependenciesManagedRuntimeService,
  ManagedRuntimeId,
  ManagedRuntimePlatform,
  ManagedRuntimeStatus,
  ManagedRuntimeStatusEntry,
} from "./contract.js";
import {
  managedRuntimeArtifacts,
  managedRuntimePlatform,
  type ManagedRuntimeArtifact,
} from "./manifest.js";
import { downloadPinnedArtifact, extractPinnedTarGz, validatePinnedArtifact } from "./download.js";
import { assertManagedVersionTarget, isPathInside, restoreActiveLink } from "./activation.js";
import { withManagedRuntimeOperationLock } from "./operationLock.js";

const execFile = promisify(execFileCallback);
const PROBE_TIMEOUT_MS = 5_000;

export interface ManagedRuntimeServiceOptions {
  dataRoot: () => string | Promise<string>;
  platform?: string;
  arch?: string;
  fetch?: typeof fetch;
  extractArchive?: (archivePath: string, destination: string) => Promise<void>;
  probeExecutable?: (executablePath: string) => Promise<string | null>;
  manifest?: (platform: ManagedRuntimePlatform) => ManagedRuntimeArtifact[];
  operationId?: () => string;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function assertRealDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("Managed runtime storage contains an unexpected non-directory entry.");
    }
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function ensureRealDirectory(path: string): Promise<void> {
  if (await assertRealDirectory(path)) return;
  try {
    await mkdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw error;
  }
  if (!(await assertRealDirectory(path))) {
    throw new Error("Managed runtime storage could not be created safely.");
  }
}

async function assertSafeManagedRoot(dataRootValue: string, create: boolean): Promise<string> {
  const dataRoot = await realpath(dataRootValue);
  const dependencyParent = join(dataRoot, "workspace-dependencies");
  const root = join(dependencyParent, "managed-runtimes");

  if (create) await ensureRealDirectory(dependencyParent);
  else if (!(await assertRealDirectory(dependencyParent))) return root;

  if (create) await ensureRealDirectory(root);
  else await assertRealDirectory(root);
  return root;
}

async function probeRuntimeExecutable(executablePath: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFile(executablePath, ["--version"], {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH ?? "" },
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    });
    return `${stdout}${stderr}`;
  } catch {
    return null;
  }
}

async function ensurePythonCommandAlias(binDirectory: string): Promise<void> {
  const alias = join(binDirectory, "python");
  try {
    await lstat(alias);
  } catch (error) {
    if (!isMissing(error)) throw error;
    await symlink("python3", alias);
  }
}

async function currentVersion(
  root: string,
  runtime: ManagedRuntimeId,
  artifact: ManagedRuntimeArtifact,
  probe: (executablePath: string) => Promise<string | null>,
): Promise<string | null> {
  const activeLink = join(root, "current");
  let relativeTarget: string;
  try {
    const linkInfo = await lstat(activeLink);
    if (!linkInfo.isSymbolicLink()) return null;
    relativeTarget = await readlink(activeLink);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }

  const versionDirectory = assertManagedVersionTarget(root, relativeTarget);
  if (!(await assertRealDirectory(versionDirectory))) {
    throw new Error("Managed runtime activation points outside its owned directory.");
  }

  const executable = join(versionDirectory, runtime, artifact.executableRelativePath);
  try {
    await access(executable, constants.X_OK);
  } catch {
    return null;
  }
  const output = await probe(executable);
  return output && artifact.expectedVersionOutput.test(output) ? artifact.version : null;
}

function createStatus(
  platform: ManagedRuntimePlatform | null,
  root: string,
  artifacts: ManagedRuntimeArtifact[] = platform ? managedRuntimeArtifacts(platform) : [],
  versions: Partial<Record<ManagedRuntimeId, string | null>> = {},
): ManagedRuntimeStatus {
  const runtimes: ManagedRuntimeStatusEntry[] = platform
    ? artifacts.map((artifact) => {
        const installedVersion = versions[artifact.runtime] ?? null;
        return {
          id: artifact.runtime,
          name: artifact.runtime === "node" ? "Node.js" : "Python",
          desiredVersion: artifact.version,
          installedVersion,
          healthy: installedVersion === artifact.version,
        };
      })
    : [
        {
          id: "node",
          name: "Node.js",
          desiredVersion: null,
          installedVersion: null,
          healthy: false,
        },
        {
          id: "python",
          name: "Python",
          desiredVersion: null,
          installedVersion: null,
          healthy: false,
        },
      ];
  return { supported: platform !== null, platform, directory: root, runtimes };
}

/** Creates the Local Host owner for explicitly managed agent runtimes. */
export function createWorkspaceDependenciesManagedRuntimeService(
  options: ManagedRuntimeServiceOptions,
): IWorkspaceDependenciesManagedRuntimeService {
  const platform = managedRuntimePlatform(options.platform, options.arch);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const extractArchive = options.extractArchive ?? extractPinnedTarGz;
  const probe = options.probeExecutable ?? probeRuntimeExecutable;
  const getArtifacts = options.manifest ?? managedRuntimeArtifacts;
  const operationId = options.operationId ?? randomUUID;
  let operationQueue: Promise<void> = Promise.resolve();

  async function runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const pending = operationQueue.then(operation, operation);
    operationQueue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  async function rootPath(create: boolean): Promise<string> {
    return assertSafeManagedRoot(await options.dataRoot(), create);
  }

  async function operationRootPath(): Promise<string> {
    const dataRoot = await realpath(await options.dataRoot());
    const dependencyParent = join(dataRoot, "workspace-dependencies");
    await ensureRealDirectory(dependencyParent);
    return join(dependencyParent, "managed-runtimes");
  }

  async function statusUnlocked(): Promise<ManagedRuntimeStatus> {
    const root = await rootPath(false);
    if (!platform) return createStatus(null, root);
    const artifacts = getArtifacts(platform);
    const exists = await assertRealDirectory(root);
    if (!exists) return createStatus(platform, root, artifacts);
    const [nodeArtifact, pythonArtifact] = artifacts;
    if (
      !nodeArtifact ||
      !pythonArtifact ||
      nodeArtifact.runtime !== "node" ||
      pythonArtifact.runtime !== "python"
    ) {
      throw new Error("Managed runtime manifest is incomplete.");
    }
    const [node, python] = await Promise.all([
      currentVersion(root, "node", nodeArtifact, probe),
      currentVersion(root, "python", pythonArtifact, probe),
    ]);
    return createStatus(platform, root, artifacts, { node, python });
  }

  return {
    getStatus: () => runExclusive(statusUnlocked),

    install: () =>
      runExclusive(async () => {
        if (!platform) {
          throw new Error("Managed runtimes are not available for this Host platform.");
        }
        const operationRoot = await operationRootPath();
        return withManagedRuntimeOperationLock(operationRoot, async () => {
          const root = await rootPath(true);
          const before = await statusUnlocked();
          if (!before.supported) {
            throw new Error("Managed runtimes are not available for this Host platform.");
          }
          if (before.runtimes.every((runtime) => runtime.healthy)) return before;

          const artifacts = getArtifacts(platform);
          const nodeArtifact = artifacts.find((artifact) => artifact.runtime === "node");
          const pythonArtifact = artifacts.find((artifact) => artifact.runtime === "python");
          if (!nodeArtifact || !pythonArtifact)
            throw new Error("Managed runtime manifest is incomplete.");
          validatePinnedArtifact(nodeArtifact);
          validatePinnedArtifact(pythonArtifact);

          const versionsDirectory = join(root, "versions");
          const versionsExists = await assertRealDirectory(versionsDirectory);
          if (!versionsExists) await mkdir(versionsDirectory);
          const id = operationId();
          if (!/^[A-Za-z0-9-]{8,80}$/u.test(id))
            throw new Error("Managed runtime operation id is invalid.");
          const stage = await mkdtemp(join(root, ".staging-"));
          const versionDirectory = join(versionsDirectory, id);
          const downloads = join(stage, "downloads");
          const stagedNode = join(stage, "node");
          const stagedPython = join(stage, "python");
          let versionPromoted = false;
          let activationChanged = false;
          let previousTarget: string | null = null;
          let temporaryLink: string | null = null;
          try {
            await mkdir(downloads);
            await Promise.all([
              mkdir(stagedNode),
              mkdir(stagedPython),
              downloadPinnedArtifact(nodeArtifact, join(downloads, "node.tar.gz"), fetchImpl),
              downloadPinnedArtifact(pythonArtifact, join(downloads, "python.tar.gz"), fetchImpl),
            ]);
            await Promise.all([
              extractArchive(join(downloads, "node.tar.gz"), stagedNode),
              extractArchive(join(downloads, "python.tar.gz"), stagedPython),
            ]);
            await ensurePythonCommandAlias(join(stagedPython, "bin"));
            const nodeExecutable = join(stagedNode, nodeArtifact.executableRelativePath);
            const pythonExecutable = join(stagedPython, pythonArtifact.executableRelativePath);
            const [
              nodeStageRoot,
              pythonStageRoot,
              resolvedNodeExecutable,
              resolvedPythonExecutable,
            ] = await Promise.all([
              realpath(stagedNode),
              realpath(stagedPython),
              realpath(nodeExecutable),
              realpath(pythonExecutable),
            ]);
            if (
              !isPathInside(nodeStageRoot, resolvedNodeExecutable) ||
              !isPathInside(pythonStageRoot, resolvedPythonExecutable)
            ) {
              throw new Error(
                "A managed runtime executable resolves outside its staging directory.",
              );
            }
            const pythonAlias = await realpath(join(stagedPython, "bin", "python"));
            if (!isPathInside(pythonStageRoot, pythonAlias)) {
              throw new Error("The managed Python command resolves outside its staging directory.");
            }
            await Promise.all([
              access(nodeExecutable, constants.X_OK),
              access(pythonExecutable, constants.X_OK),
            ]);
            const [nodeOutput, pythonOutput] = await Promise.all([
              probe(nodeExecutable),
              probe(pythonExecutable),
            ]);
            if (!nodeOutput || !nodeArtifact.expectedVersionOutput.test(nodeOutput)) {
              throw new Error(
                `The installed Node.js runtime did not report the pinned ${nodeArtifact.version} version.`,
              );
            }
            if (!pythonOutput || !pythonArtifact.expectedVersionOutput.test(pythonOutput)) {
              throw new Error(
                `The installed Python runtime did not report the pinned ${pythonArtifact.version} version.`,
              );
            }

            await rm(downloads, { recursive: true, force: true });
            await rename(stage, versionDirectory);
            versionPromoted = true;

            const activeLink = join(root, "current");
            let activeLinkExists = false;
            try {
              const info = await lstat(activeLink);
              if (!info.isSymbolicLink())
                throw new Error("Managed runtime activation path is not a symbolic link.");
              activeLinkExists = true;
            } catch (error) {
              if (!isMissing(error)) throw error;
            }
            if (activeLinkExists) {
              previousTarget = await readlink(activeLink);
              assertManagedVersionTarget(root, previousTarget);
            }
            temporaryLink = join(root, `.current-${id}`);
            await symlink(join("versions", id), temporaryLink, "dir");
            await rename(temporaryLink, activeLink);
            temporaryLink = null;
            activationChanged = true;
            const activatedStatus = await statusUnlocked();
            if (!activatedStatus.runtimes.every((runtime) => runtime.healthy)) {
              throw new Error(
                "Managed runtime installation failed its post-activation health check.",
              );
            }
            return activatedStatus;
          } catch (error) {
            if (activationChanged) {
              try {
                await restoreActiveLink(
                  root,
                  join(root, "current"),
                  join("versions", id),
                  previousTarget,
                );
              } catch (rollbackError) {
                throw new AggregateError(
                  [error, rollbackError],
                  "Managed runtime activation failed and rollback could not restore the previous set.",
                );
              }
            }
            if (versionPromoted)
              await rm(versionDirectory, { recursive: true, force: true }).catch(() => undefined);
            throw error;
          } finally {
            if (temporaryLink) await rm(temporaryLink, { force: true }).catch(() => undefined);
            await rm(stage, { recursive: true, force: true }).catch(() => undefined);
          }
        });
      }),

    reset: () =>
      runExclusive(async () => {
        if (!platform) return statusUnlocked();
        const root = await operationRootPath();
        return withManagedRuntimeOperationLock(root, async () => {
          if (await assertRealDirectory(root)) await rm(root, { recursive: true, force: true });
          return statusUnlocked();
        });
      }),
  };
}
