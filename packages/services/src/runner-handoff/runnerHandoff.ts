// Move to runner (specs/cloud-runner-sessions.md, "Desktop: Move to runner"). The window's Local Host
// serves this on its SSH remote connections only, to the desktop window's own renderer: it reads the
// project of a local task on this Mac and copies it to a new folder on the runner over that
// connection. It keeps no state between calls.
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface RunnerHandoffCopyRequest {
  /** The local project (an absolute path of a Git repository on this Mac). */
  localWorkspacePath: string;
  /**
   * The task being moved. The Host copies only when this is a local task of exactly that project in
   * its own task index; any other folder is never archived.
   */
  sourceTaskId: string;
  /** The folder on the runner that receives the new project folder: `~`, `~/…` or absolute. */
  runnerParentPath: string;
  /** The new folder's name: letters, digits, `.`, `_` or `-`; it must not exist on the runner. */
  folderName: string;
  /** The user's explicit choice to also copy files that may contain secrets. */
  includeSecretFiles?: boolean;
}

export interface RunnerHandoffCopyResult {
  /** The new folder on the runner, canonical (`pwd -P` there). */
  remotePath: string;
  copiedFiles: number;
  /** Size of the archive that was sent. */
  archiveBytes: number;
  /** Files left out because they may contain secrets. */
  skippedSecretFiles: string[];
  /** Nested repositories left out with their content. */
  skippedNestedRepositories: string[];
}

/** The new folder's name on the runner. */
export const RUNNER_HANDOFF_FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;

/** Why `path` cannot be the folder on the runner, or null. The Host enforces it; the dialog shows it early. */
export function runnerParentPathProblem(path: string): string | null {
  if (!path) return "Choose a folder on the runner.";
  for (const character of path) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f)
      return "The folder on the runner cannot contain control characters.";
  }
  if (!(path === "~" || path.startsWith("~/") || path.startsWith("/"))) {
    return "Use ~, a folder under ~ or an absolute path for the folder on the runner.";
  }
  if (path.split("/").includes("..")) return "The folder on the runner cannot contain '..'.";
  return null;
}

/** The Git part of a move (specs/task-host-move.md, "Desktop"); absent when the project was copied. */
export interface RunnerHandoffGitMove {
  moveId: string;
  /** The runner worktree's branch: `<source branch>-<move id 8>`. */
  branch: string;
  baseCommit: string;
  snapshotCommit: string;
  /** The runner worktree's `remote:ssh:` identity on this connection. */
  runnerWorkspaceIdentity: string;
}

export interface RunnerHandoffMoveResult extends RunnerHandoffCopyResult {
  git?: RunnerHandoffGitMove;
}

export interface RunnerMoveBackRequest {
  /** The runner worktree (the remote workspace path of the runner task). */
  runnerWorkspacePath: string;
  /** Its `remote:ssh:` identity; it must be the identity of that path on this connection. */
  runnerWorkspaceIdentity: string;
  /** The runner task that moves back (recorded, informational). */
  runnerTaskId: string;
  includeSecretFiles?: boolean;
}

export interface RunnerMoveBackResult {
  moveId: string;
  /** The new managed local worktree; the new local task's workspace path and identity. */
  worktreePath: string;
  branch: string;
  baseCommit: string;
  /** The local task the move started from. */
  sourceTaskId: string;
  /** Untracked runner files that came back. */
  returnedFiles: number;
  skippedSecretFiles: string[];
  skippedNestedRepositories: string[];
}

export interface IRunnerHandoffService {
  /** Copies the files Git sees in the local project to a new folder on the runner. */
  copyLocalProject(request: RunnerHandoffCopyRequest): Promise<RunnerHandoffCopyResult>;
  /**
   * Moves the local project's Git state (branch, base commit, uncommitted changes) into a new runner
   * worktree, or copies it when the repository has no commit (specs/task-host-move.md, "Desktop").
   */
  moveLocalProject(request: RunnerHandoffCopyRequest): Promise<RunnerHandoffMoveResult>;
  /** Brings a moved runner task's Git state back into a new managed local worktree. */
  moveTaskBack(request: RunnerMoveBackRequest): Promise<RunnerMoveBackResult>;
}

export const IRunnerHandoffService = createServiceDescriptor<IRunnerHandoffService>(
  ServiceChannels.RunnerHandoff,
);
