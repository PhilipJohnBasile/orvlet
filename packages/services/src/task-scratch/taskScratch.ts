// Per-task scratch folders (specs/task-scratch.md, ledger row 1681). The Host that owns the
// workspace owns them: `<orvlet data root>/task-scratch/v1/<workspaceHash>/<taskKey>/`. Files the
// agent writes there are notes and intermediates: they are listed in a collapsed Scratch section,
// never in Artifacts, task outputs or review changes, and are copied into the workspace only when
// the user promotes one. The folder is removed only with its task.
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { resolveArtifactTaskKey } from "../artifacts/artifactStore.js";
import { workspaceOutputsKey } from "../task-outputs/taskOutputStore.js";

export const TASK_SCRATCH_MAX_LISTED = 500;
export const TASK_SCRATCH_MAX_DEPTH = 6;

export interface TaskScratchScope {
  /** `<orvlet data root>/task-scratch/v1`. */
  rootDir: string;
  /** `workspaceIdentity?.trim() || workspacePath`. */
  workspaceKey: string;
  taskId: string;
}

export interface TaskScratchFile {
  /** Relative to the task's scratch folder, `/`-separated. */
  path: string;
  size: number;
  modifiedAt: number;
}

export function taskScratchDir(scope: TaskScratchScope): string {
  return join(scope.rootDir, workspaceOutputsKey(scope.workspaceKey), resolveArtifactTaskKey(scope.taskId));
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Lexical check used by derivation (no I/O): is `path` inside `scratchDir`? */
export function isTaskScratchPath(path: string, scratchDir: string): boolean {
  if (!path || !isAbsolute(path)) return false;
  return inside(resolve(scratchDir), resolve(path)) && resolve(path) !== resolve(scratchDir);
}

/** Creates the folder (mode 0700) and returns its real path. */
export async function ensureTaskScratchDir(scope: TaskScratchScope): Promise<string> {
  const dir = taskScratchDir(scope);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return realpath(dir);
}

/** Regular files under the folder (no symlinks followed), newest first, bounded. */
export async function listTaskScratchFiles(scope: TaskScratchScope): Promise<TaskScratchFile[]> {
  const root = taskScratchDir(scope);
  const files: TaskScratchFile[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > TASK_SCRATCH_MAX_DEPTH || files.length >= TASK_SCRATCH_MAX_LISTED) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= TASK_SCRATCH_MAX_LISTED) return;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile()) {
        const info = await stat(full);
        files.push({ path: relative(root, full).split("\\").join("/"), size: info.size, modifiedAt: info.mtimeMs });
      }
    }
  }
  await walk(root, 0);
  return files.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

/**
 * Promote: copies one scratch file into the workspace (default: its file name at the workspace
 * root, a numeric suffix when the name is taken; never overwrites). Returns the workspace-relative
 * path, which the caller then opens or captures as an artifact.
 */
export async function promoteTaskScratchFile(
  scope: TaskScratchScope & { file: string; workspacePath: string; destination?: string },
): Promise<{ path: string }> {
  const root = await realpath(taskScratchDir(scope));
  const source = resolve(root, scope.file);
  if (!inside(root, source) || source === root) throw new Error("The file is not in this task's scratch folder");
  const sourceInfo = await lstat(source);
  if (!sourceInfo.isFile()) throw new Error("Only a regular file can be promoted");
  if (!inside(root, await realpath(source))) throw new Error("The file is not in this task's scratch folder");
  const workspace = await realpath(scope.workspacePath);
  const wanted = scope.destination?.trim() || basename(source);
  const target = resolve(workspace, wanted);
  if (!inside(workspace, target) || target === workspace) throw new Error("The destination is outside the workspace");
  await mkdir(resolve(target, ".."), { recursive: true });
  const dot = wanted.lastIndexOf(".");
  const stem = dot > 0 ? target.slice(0, target.length - (wanted.length - dot)) : target;
  const extension = dot > 0 ? wanted.slice(dot) : "";
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = attempt === 0 ? target : `${stem}-${attempt + 1}${extension}`;
    try {
      await copyFile(source, candidate, constants.COPYFILE_EXCL);
      return { path: relative(workspace, candidate).split("\\").join("/") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Could not find a free file name in the workspace");
}

/** Called only when the task itself is deleted. */
export async function removeTaskScratchDir(scope: TaskScratchScope): Promise<void> {
  const dir = taskScratchDir(scope);
  if (!inside(resolve(scope.rootDir), resolve(dir)) || resolve(dir) === resolve(scope.rootDir)) return;
  await rm(dir, { recursive: true, force: true });
}
