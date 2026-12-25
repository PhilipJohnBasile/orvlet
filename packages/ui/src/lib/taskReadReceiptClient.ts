// The app's side of the task read/unread receipt (ledger row 1840; specs/task-quick-actions.md,
// "Read-state receipts"): a change is sent with the revision the window saw, and the window's task
// cache then holds what the Host answered, a changed receipt or the current one after a conflict.
import type { IOrvletTaskService } from "@orvlet/services";
import type { OrvletTaskMeta, TaskReadReceiptUpdateResult } from "@orvlet/shared";
import {
  reconcileTaskQueryCacheUnread,
  useTaskQueryCacheStore,
} from "@/store/taskQueryCacheStore.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";

type ReceiptService = Pick<IOrvletTaskService, "setTaskReadReceipt" | "setTaskUnread">;
type ReceiptTask = Pick<OrvletTaskMeta, "taskId" | "workspacePath" | "workspaceIdentity" | "unreadAt" | "readRevision">;

/** Records the answer in the window's task cache: the first unread result and the revision to use next. */
export function applyTaskReadReceiptToCache(
  task: Pick<OrvletTaskMeta, "taskId" | "workspacePath" | "workspaceIdentity">,
  result: TaskReadReceiptUpdateResult,
): void {
  const unreadAt = result.receipt.state === "unread" ? result.receipt.firstUnreadAt : undefined;
  reconcileTaskQueryCacheUnread(task, unreadAt);
  const state = useTaskQueryCacheStore.getState();
  const cached = state.taskMetaByEntityKey[buildTaskEntityKey(task)];
  if (cached) state.updateTaskMetaPreservingMembership({ ...cached, unreadAt, readRevision: result.receipt.revision });
}

/**
 * Marks a task read or unread with the revision this window saw. A task whose revision is unknown (an
 * older Host) uses the earlier compare-and-clear. Returns the Host's receipt; a conflict means the task
 * changed meanwhile and nothing was changed.
 */
export async function changeTaskReadReceipt(
  service: ReceiptService,
  task: ReceiptTask,
  read: boolean,
  fallbackExpectedUnreadAt?: number,
): Promise<TaskReadReceiptUpdateResult> {
  const scope = {
    taskId: task.taskId,
    workspacePath: task.workspacePath,
    ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity } : {}),
  };
  if (task.readRevision) {
    const result = await service.setTaskReadReceipt({ ...scope, read, revision: task.readRevision });
    applyTaskReadReceiptToCache(task, result);
    return result;
  }
  const expectedUnreadAt = fallbackExpectedUnreadAt ?? task.unreadAt;
  const meta = await service.setTaskUnread({
    ...scope,
    unread: !read,
    ...(read && typeof expectedUnreadAt === "number" ? { expectedUnreadAt } : {}),
  });
  const result: TaskReadReceiptUpdateResult = {
    status: "ok",
    receipt: {
      taskId: task.taskId,
      state: typeof meta.unreadAt === "number" ? "unread" : "read",
      ...(typeof meta.unreadAt === "number" ? { firstUnreadAt: meta.unreadAt } : {}),
      revision: meta.readRevision ?? "rv1.0",
    },
  };
  reconcileTaskQueryCacheUnread(task, meta.unreadAt);
  return result;
}
