// What the delete confirmation says about forks (specs/task-history-deletion.md, "Forks"): a fork is a
// task of its own and keeps its copy of the conversation and the files it links.
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";

interface ForkCandidate {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  forkedFromTaskId?: string;
}

const workspaceKey = (task: { workspacePath: string; workspaceIdentity?: string }) =>
  task.workspaceIdentity?.trim() || task.workspacePath;

/** Forks of the task among the tasks this window's task list holds, in the same workspace. Pure. */
export function countTaskForks(
  task: { taskId: string; workspacePath: string; workspaceIdentity?: string },
  tasks: Iterable<ForkCandidate>,
): number {
  const key = workspaceKey(task);
  let count = 0;
  for (const entry of tasks) {
    if (entry.forkedFromTaskId === task.taskId && entry.taskId !== task.taskId && workspaceKey(entry) === key) count += 1;
  }
  return count;
}

/** The fork sentence(s) appended to the delete confirmation's description. */
export function taskDeleteForkNote(
  intl: { formatMessage(descriptor: { id: string }, values?: Record<string, string | number>): string },
  task: { taskId: string; workspacePath: string; workspaceIdentity?: string },
): string {
  const count = countTaskForks(task, Object.values(useTaskQueryCacheStore.getState().taskMetaByEntityKey) as ForkCandidate[]);
  const note = intl.formatMessage({ id: "confirmDialog.taskDeleteForks" });
  return count > 0 ? `${intl.formatMessage({ id: "confirmDialog.taskDeleteForkCount" }, { count })} ${note}` : note;
}
