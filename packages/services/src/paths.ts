/* Path retention rule: the legacy task photo and provider config paths stay here. */
import { lstatSync } from "node:fs";
import { cp } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { homedir } from "node:os";

let _dataBaseDir: string | null = null;
const envDataBaseDir = process.env.ORVLET_DATA_BASE_DIR?.trim() || null;
const defaultDataBaseDir = process.env.HOME?.trim() || homedir();

/** Set the base directory for app data (replaces homedir() prefix). */
export function setDataBaseDir(dir: string | null): void {
  _dataBaseDir = dir?.trim() || null;
  // The data root is derived from the base directory, so a new base must re-resolve it.
  resolvedOrvletDataRootDir = null;
}

/** Get the current base directory. Priority: setDataBaseDir() > env ORVLET_DATA_BASE_DIR > homedir(). */
export function getDataBaseDir(): string {
  if (_dataBaseDir) return _dataBaseDir;
  if (envDataBaseDir) return envDataBaseDir;
  // The service instance starts the backdrop update task; if each call dynamically reads HOME,
  // After tests or a host switch change the environment variable, old instances may write data into the new instance directory.
  return defaultDataBaseDir;
}

/** Data root directory name for this build. */
export const ORVLET_DATA_ROOT_DIR_NAME = ".orvlet";
let resolvedOrvletDataRootDir: string | null = null;

/** Data root for this build: `{dataBaseDir}/.orvlet`. */
export function getOrvletDataRootDir(): string {
  if (resolvedOrvletDataRootDir) return resolvedOrvletDataRootDir;
  resolvedOrvletDataRootDir = join(getDataBaseDir(), ORVLET_DATA_ROOT_DIR_NAME);
  return resolvedOrvletDataRootDir;
}

/** Real work directory for non-project dialogue sharing; default ~/.orvlet/workspace/default. */
export function getConversationWorkspaceDir(): string {
  return join(getOrvletDataRootDir(), "workspace", "default");
}

/** The dot's own research workspace (specs/dots.md): not the "No project" workspace. */
export function getDotResearchWorkspaceDir(): string {
  return join(getOrvletDataRootDir(), "dot", "research");
}

/** {dataBaseDir}/.orvlet/v2 */
export function getAppConfigDir(): string {
  return join(getOrvletDataRootDir(), "v2");
}

export function getExportLogStageDir(): string {
  return join(getOrvletDataRootDir(), "export-log-stage");
}

export function getExportLogDir(): string {
  return join(getOrvletDataRootDir(), "export-log");
}

export function getGitCheckpointIndexRootDir(): string {
  return join(getOrvletDataRootDir(), "git-checkpoint-index");
}

/** ~/.orvlet/v2/tasks-index.sqlite */
export function getTasksIndexDatabasePath(): string {
  return join(getAppConfigDir(), "tasks-index.sqlite");
}

/** workspace Level Identity Key: Remote Priority Use workspaceIdentity, Local Returns workspacePath. */
function getWorkspaceKey(workspacePath: string, workspaceIdentity?: string): string {
  return workspaceIdentity?.trim() || workspacePath;
}

/** and Orvlet session Persistence Unanimous: Use workspaceKey of SHA-256 Previous 12 The place */
export function getWorkspaceHash(workspacePath: string, workspaceIdentity?: string): string {
  return createHash("sha256")
    .update(getWorkspaceKey(workspacePath, workspaceIdentity))
    .digest("hex")
    .slice(0, 12);
}

/** ~/.orvlet/v2/sessions/{workspaceHash} */
function getTaskSessionDir(workspacePath: string, workspaceIdentity?: string): string {
  return join(getAppConfigDir(), "sessions", getWorkspaceHash(workspacePath, workspaceIdentity));
}

/** ~/.orvlet/v2/sessions/{workspaceHash}/{taskId}.json */
export function getLegacyTaskSessionSnapshotPath(
  workspacePath: string,
  taskId: string,
  workspaceIdentity?: string,
): string {
  return join(getTaskSessionDir(workspacePath, workspaceIdentity), `${taskId}.json`);
}

/** ~/.orvlet/v2/sessions/{workspaceHash}/{taskId}.deleted.json */
export function getLegacyDeletedTaskSessionSnapshotPath(
  workspacePath: string,
  taskId: string,
  workspaceIdentity?: string,
): string {
  return join(getTaskSessionDir(workspacePath, workspaceIdentity), `${taskId}.deleted.json`);
}

/**
 * Copy the .orvlet/v2 data directory from one base dir to another.
 * Excludes setting.json and its transient atomic-write siblings — bootstrap
 * state must only live at the default homedir location.
 */
export async function copyDataDirectory(oldBaseDir: string, newBaseDir: string): Promise<void> {
  const oldDir = join(oldBaseDir, ".orvlet", "v2");
  const newDir = join(newBaseDir, ".orvlet", "v2");
  await cp(oldDir, newDir, {
    recursive: true,
    force: false,
    filter: (source) => {
      const sourceName = basename(source);
      if (sourceName === "setting.json" || sourceName.startsWith("setting.json.")) {
        // setting.json.lock and setting.json.*.tmp Created by atoms in short time/to remove,
        // Scanning to the disappearance lock will trigger ENOENT, And the data directory migration fails.
        // These documents belong bootstrap Write in the middle mode, not to move to the new data root.
        return false;
      }
      // Symbolic links are not copied into the new data root.
      try {
        if (lstatSync(source).isSymbolicLink()) return false;
      } catch {
        // lstat When failure, let it go cp Self-treatment
      }
      return true;
    },
  });
}
