// Per-task scratch folder keys (specs/task-scratch.md). The Host's task outputs, artifacts and
// scratch folders and the CLI's scratch folder use these same keys, so both sides name one folder:
// `<root>/<workspaceHash>/<taskKey>/`.
import { createHash } from "node:crypto";
import { join } from "node:path";

const TASK_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** The folder name of a workspace (`workspaceIdentity?.trim() || workspacePath`). */
export function taskScratchWorkspaceHash(workspaceKey: string): string {
  if (typeof workspaceKey !== "string" || !workspaceKey.trim()) throw new Error("Workspace is missing");
  return sha256Hex(`workspace\0${workspaceKey.trim()}`).slice(0, 32);
}

/** The folder name of a task: the id itself when it is a safe name, else a hash of it. */
export function taskScratchTaskKey(taskId: string): string {
  if (typeof taskId !== "string" || taskId.length === 0) throw new Error("Task id is missing");
  return TASK_KEY_PATTERN.test(taskId) ? taskId : `h${sha256Hex(`task\0${taskId}`).slice(0, 48)}`;
}

/** `<root>/<workspaceHash>/<taskKey>`, where root is `<orvlet data root>/task-scratch/v1`. */
export function taskScratchDirectory(root: string, workspaceKey: string, taskId: string): string {
  return join(root, taskScratchWorkspaceHash(workspaceKey), taskScratchTaskKey(taskId));
}
