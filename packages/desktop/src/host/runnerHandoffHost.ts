// Move to runner on the window's Local Host (specs/cloud-runner-sessions.md, "Desktop: Move to
// runner"). Served on the Host's SSH connections only, to the desktop window's own renderer: it reads
// the project of a local task on this Mac, archives the files Git sees and unpacks them into a new
// folder on the runner over that connection. It keeps no state; nothing is retried.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { IRemoteBackend } from "@orvlet/server/remote";
import type { RemoteTarget } from "@orvlet/shared/remoteTarget";
import {
  buildPosixShellExecCommand,
  quotePosixPathArg,
  quotePosixShellArg,
} from "@orvlet/server/remote/posixShell.js";
import {
  IRunnerHandoffService,
  RUNNER_HANDOFF_FOLDER_NAME,
  runnerParentPathProblem,
  type RunnerHandoffCopyRequest,
  type RunnerHandoffCopyResult,
  type RunnerHandoffMoveResult,
  type RunnerMoveBackResult,
} from "@orvlet/services/runner-handoff/runnerHandoff";
import type { IOrvletTaskService } from "@orvlet/services/session/orvletTaskService";
import type { ServiceCollection } from "@orvlet/services/collection";
import { moveLocalProjectWithGit, moveTaskBackWithGit } from "./runnerMoveHost.js";
import { listGitVisibleFiles, selectHandoffFiles } from "@orvlet/shared/node";

const RUNNER_HANDOFF_MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
/** Private staging folder for the archive on the runner, under its home folder. */
export const RUNNER_HANDOFF_STAGING_RELATIVE = ".orvlet/tmp/runner-handoff";

// The system bsdtar on macOS (the desktop's platform), never a `tar` earlier on PATH: a GNU tar
// there does not know the metadata flags. bsdtar writes no AppleDouble files, extended attributes,
// ACLs or file flags with these.
const LOCAL_TAR = process.platform === "darwin" ? "/usr/bin/tar" : "tar";
const LOCAL_TAR_METADATA_FLAGS =
  process.platform === "darwin"
    ? ["--no-mac-metadata", "--no-xattrs", "--no-acls", "--no-fflags"]
    : [];
const EXIT_EXISTS = 17;
const EXIT_PARENT = 20;
const EXIT_FOLDER = 21;
const EXIT_UNPACK = 22;
const EXIT_NO_TAR = 23;
const REMOTE_OUTPUT_LIMIT = 64 * 1024;

type RunnerBackend = Pick<IRemoteBackend, "exec" | "upload">;

interface RemoteResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a POSIX sh script on the runner (`/bin/sh -c`, whatever the login shell is). */
async function runRemoteScript(backend: RunnerBackend, script: string): Promise<RemoteResult> {
  const stream = await backend.exec(buildPosixShellExecCommand(script));
  let stdout = "";
  let stderr = "";
  const append = (current: string, chunk: Buffer | string) =>
    (current + chunk.toString()).slice(-REMOTE_OUTPUT_LIMIT);
  const closed = new Promise<number>((resolve) => stream.onClose((code) => resolve(code)));
  stream.stdout.on("data", (chunk: Buffer | string) => (stdout = append(stdout, chunk)));
  stream.stderr.on("data", (chunk: Buffer | string) => (stderr = append(stderr, chunk)));
  stream.stdin.end();
  return { code: await closed, stdout, stderr };
}

/** Writes the selected files as a tar archive (file entries only, no macOS metadata) and returns its size. */
function writeArchive(cwd: string, files: readonly string[], archivePath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      LOCAL_TAR,
      ["-c", "-f", "-", "--no-recursion", ...LOCAL_TAR_METADATA_FLAGS, "--null", "-T", "-"],
      { cwd, env: { ...process.env, COPYFILE_DISABLE: "1" }, stdio: ["pipe", "pipe", "pipe"] },
    );
    const output = createWriteStream(archivePath, { mode: 0o600 });
    let size = 0;
    let stderr = "";
    let failed = false;
    const fail = (error: Error) => {
      if (failed) return;
      failed = true;
      child.kill("SIGTERM");
      output.destroy();
      reject(error);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > RUNNER_HANDOFF_MAX_ARCHIVE_BYTES) {
        fail(new Error("The project is larger than 512 MiB; a move copies at most that much."));
        return;
      }
      if (!output.write(chunk)) {
        child.stdout.pause();
        output.once("drain", () => child.stdout.resume());
      }
    });
    child.stderr.on(
      "data",
      (chunk: Buffer) => (stderr = (stderr + chunk.toString("utf8")).slice(-4096)),
    );
    child.once("error", (error) => fail(new Error(`Could not start tar: ${error.message}`)));
    output.once("error", (error) => fail(error));
    child.once("close", (code) => {
      if (failed) return;
      if (code !== 0) {
        fail(
          new Error(`Could not archive the project: ${stderr.trim() || `tar exited with ${code}`}`),
        );
        return;
      }
      output.end(() => resolve(size));
    });
    child.stdin.end(Buffer.from(files.map((file) => `${file}\0`).join(""), "utf8"));
  });
}

function assertRequest(request: RunnerHandoffCopyRequest): void {
  if (typeof request.localWorkspacePath !== "string" || !isAbsolute(request.localWorkspacePath)) {
    throw new Error("The project path must be an absolute path on this Mac.");
  }
  if (typeof request.sourceTaskId !== "string" || !request.sourceTaskId.trim()) {
    throw new Error("Choose the task to move.");
  }
  if (
    typeof request.folderName !== "string" ||
    !RUNNER_HANDOFF_FOLDER_NAME.test(request.folderName)
  ) {
    throw new Error("The runner folder name may use letters, digits, '.', '_' and '-'.");
  }
  const problem =
    typeof request.runnerParentPath === "string"
      ? runnerParentPathProblem(request.runnerParentPath)
      : "Choose a folder on the runner.";
  if (problem) throw new Error(problem);
}

/**
 * The runner side of a copy (`/bin/sh`). The new folder is created here and only here, so a failed
 * unpack removes exactly that folder (never anything that existed before). `--no-same-owner` keeps
 * the SSH user's ownership even when that user is root (GNU tar and bsdtar restore the archive's
 * owner as root by default; the archive carries the Mac's uid and gid).
 */
function unpackScript(remoteArchive: string, parent: string, folder: string): string {
  const quotedFolder = quotePosixShellArg(folder);
  const exists = `[ -e ${quotedFolder} ] || [ -h ${quotedFolder} ]`;
  return [
    `archive=${quotePosixShellArg(remoteArchive)}`,
    `trap 'rm -f "$archive"' EXIT`,
    `command -v tar >/dev/null 2>&1 || { echo "tar is not installed on the runner." >&2; exit ${EXIT_NO_TAR}; }`,
    `parent=${quotePosixPathArg(parent)}`,
    `mkdir -p "$parent" || exit ${EXIT_PARENT}`,
    `cd "$parent" || exit ${EXIT_PARENT}`,
    `here=$(pwd -P) || exit ${EXIT_PARENT}`,
    `if ${exists}; then exit ${EXIT_EXISTS}; fi`,
    `mkdir ${quotedFolder} || { if ${exists}; then exit ${EXIT_EXISTS}; fi; exit ${EXIT_FOLDER}; }`,
    `cd ${quotedFolder} || { rmdir ${quotedFolder} 2>/dev/null; exit ${EXIT_FOLDER}; }`,
    `tar -x --no-same-owner -f "$archive" || { cd "$here" && rm -rf -- ${quotedFolder}; exit ${EXIT_UNPACK}; }`,
    "pwd -P",
  ].join("\n");
}

function unpackError(result: RemoteResult, parent: string, folder: string): Error {
  const detail = result.stderr.trim().split("\n").slice(-3).join(" ").trim();
  const display = `${parent.replace(/\/+$/u, "") || "/"}/${folder}`;
  switch (result.code) {
    case EXIT_EXISTS:
      return new Error(
        `The runner already has ${display}. Remove or rename it there, or choose another folder.`,
      );
    case EXIT_PARENT:
      return new Error(`Could not create ${parent} on the runner${detail ? `: ${detail}` : "."}`);
    case EXIT_FOLDER:
      return new Error(`Could not create ${display} on the runner${detail ? `: ${detail}` : "."}`);
    case EXIT_UNPACK:
      return new Error(`Could not unpack the project on the runner${detail ? `: ${detail}` : "."}`);
    case EXIT_NO_TAR:
      return new Error("tar is not installed on the runner.");
    default:
      return new Error(
        `The copy to the runner failed (exit ${result.code})${detail ? `: ${detail}` : "."}`,
      );
  }
}

/** The private staging folder on the runner (absolute), created with mode 700. */
async function prepareStaging(backend: RunnerBackend): Promise<string> {
  const result = await runRemoteScript(
    backend,
    [
      "umask 077",
      `staging="$HOME/${RUNNER_HANDOFF_STAGING_RELATIVE}"`,
      'mkdir -p "$staging" && chmod 700 "$staging" && cd "$staging" && pwd -P',
    ].join("\n"),
  );
  const staging = result.stdout.trim().split("\n").at(-1)?.trim() ?? "";
  if (result.code !== 0 || !staging.startsWith("/")) {
    throw new Error(
      `Could not prepare the runner: ${result.stderr.trim() || `exit ${result.code}`}`,
    );
  }
  return staging;
}

export interface RunnerHandoffHostOptions {
  /**
   * Whether `taskId` is a local task of exactly `workspacePath` in this Host's own task index (no
   * remote identity). Only such a project is ever read; any other path is refused before it is read.
   */
  isLocalTask: (params: { workspacePath: string; taskId: string }) => Promise<boolean>;
  /** One line per copy (counts only, never file names or contents). */
  log?: (message: string) => void;
  /**
   * This connection's SSH target and the Host's data root, for the Git-state move
   * (specs/task-host-move.md, "Desktop"). Without them a move falls back to the copy and a move back
   * is refused.
   */
  moves?: { target: Extract<RemoteTarget, { kind: "ssh" }>; dataRoot: () => string };
}

/**
 * The Host's local task check for `isLocalTask`: the task is in this Host's own task index under the
 * project path alone (no workspace identity is passed, so a remote task is never found by path), its
 * project is exactly that path and its identity is that path (`workspaceIdentity?.trim() ||
 * workspacePath`), never a remote identity. Any failure answers false.
 */
export function createLocalTaskCheck(
  getTaskService: () => Pick<IOrvletTaskService, "getTaskMeta"> | null | undefined,
): RunnerHandoffHostOptions["isLocalTask"] {
  return async ({ workspacePath, taskId }) => {
    try {
      const meta = await getTaskService()?.getTaskMeta({ workspacePath, taskId });
      if (!meta || meta.taskId !== taskId || meta.workspacePath !== workspacePath) return false;
      return (meta.workspaceIdentity?.trim() || meta.workspacePath) === workspacePath;
    } catch {
      return false;
    }
  };
}

const NOT_A_LOCAL_TASK = "Only the project of a local task can be copied to a runner.";
const DESKTOP_ONLY = "Moving a task to a runner is available in the desktop app only.";
const NO_MOVE_BACK = "This connection cannot move a task back. Reconnect and try again.";

/** The service registered on one SSH connection of the window Host. */
export function createRunnerHandoffHostService(
  backend: RunnerBackend,
  options: RunnerHandoffHostOptions,
): IRunnerHandoffService {
  const checkedLocalProject = async (request: RunnerHandoffCopyRequest): Promise<string> => {
    assertRequest(request);
    const isLocalTask = await options
      .isLocalTask({ workspacePath: request.localWorkspacePath, taskId: request.sourceTaskId })
      .catch(() => false);
    if (!isLocalTask) throw new Error(NOT_A_LOCAL_TASK);
    return realpath(request.localWorkspacePath);
  };
  const moveContext = options.moves
    ? {
        backend,
        target: options.moves.target,
        dataRoot: options.moves.dataRoot,
        prepareStaging: () => prepareStaging(backend),
        ...(options.log ? { log: options.log } : {}),
      }
    : undefined;
  const copy = async (
    request: RunnerHandoffCopyRequest,
    localCwd: string,
  ): Promise<RunnerHandoffCopyResult> => {
      const listed = await listGitVisibleFiles(
        localCwd,
        `${request.localWorkspacePath} is not a Git repository; moving a task to a runner copies the files Git sees.`,
      );
      const selection = await selectHandoffFiles(
        localCwd,
        listed,
        request.includeSecretFiles === true,
      );
      const localTemp = await mkdtemp(join(tmpdir(), "orvlet-runner-handoff-"));
      let remoteArchive: string | undefined;
      try {
        const archivePath = join(localTemp, "project.tar");
        const archiveBytes = await writeArchive(localCwd, selection.files, archivePath);
        remoteArchive = `${await prepareStaging(backend)}/${randomUUID()}.tar`;
        await backend.upload(archivePath, remoteArchive);
        const result = await runRemoteScript(
          backend,
          unpackScript(remoteArchive, request.runnerParentPath, request.folderName),
        );
        // The unpack script removes the staged archive itself (trap on exit).
        remoteArchive = undefined;
        const remotePath = result.stdout.trim().split("\n").at(-1)?.trim() ?? "";
        if (result.code !== 0)
          throw unpackError(result, request.runnerParentPath, request.folderName);
        if (!remotePath.startsWith("/"))
          throw new Error("The runner did not report the new folder.");
        options.log?.(
          `copied ${selection.files.length} files (${archiveBytes} bytes) to a runner folder; left out ${selection.skippedSecrets.length} secret files and ${selection.skippedFolders.length} nested repositories`,
        );
        return {
          remotePath,
          copiedFiles: selection.files.length,
          archiveBytes,
          skippedSecretFiles: selection.skippedSecrets,
          skippedNestedRepositories: selection.skippedFolders,
        };
      } finally {
        if (remoteArchive) {
          // An upload that failed half way leaves a partial archive in the private staging folder.
          await runRemoteScript(backend, `rm -f ${quotePosixShellArg(remoteArchive)}`).catch(
            () => undefined,
          );
        }
        await rm(localTemp, { recursive: true, force: true });
      }
  };
  return {
    async copyLocalProject(request): Promise<RunnerHandoffCopyResult> {
      return copy(request, await checkedLocalProject(request));
    },
    async moveLocalProject(request): Promise<RunnerHandoffMoveResult> {
      const localCwd = await checkedLocalProject(request);
      const moved = moveContext
        ? await moveLocalProjectWithGit(moveContext, request, localCwd)
        : null;
      // A repository without a commit has no Git state to carry: the files are copied instead.
      return moved ?? copy(request, localCwd);
    },
    async moveTaskBack(request): Promise<RunnerMoveBackResult> {
      if (!moveContext) throw new Error(NO_MOVE_BACK);
      return moveTaskBackWithGit(moveContext, request);
    },
  };
}

/**
 * Registers the copy service on one connection of the window Host (packages/desktop/src/host/index.ts,
 * createWindowRemoteConnectionHandle). Runners are SSH hosts, so only an SSH connection gets it.
 */
export function registerRunnerHandoffHostService(
  services: Pick<ServiceCollection, "register">,
  target: Pick<RemoteTarget, "kind">,
  backend: RunnerBackend,
  options: RunnerHandoffHostOptions,
): boolean {
  if (target.kind !== "ssh") return false;
  services.register(IRunnerHandoffService, createRunnerHandoffHostService(backend, options));
  return true;
}

/**
 * The copy service an attachment of `clientMode` sees instead of the real one, or undefined for the
 * desktop window's own renderer. A web remote client never reads and uploads a local project.
 */
export function runnerHandoffChannelOverride(clientMode: string): IRunnerHandoffService | undefined {
  if (clientMode === "desktop-continuous") return undefined;
  return {
    copyLocalProject: () => Promise.reject(new Error(DESKTOP_ONLY)),
    moveLocalProject: () => Promise.reject(new Error(DESKTOP_ONLY)),
    moveTaskBack: () => Promise.reject(new Error(DESKTOP_ONLY)),
  };
}
