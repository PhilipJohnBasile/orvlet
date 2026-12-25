import { mcpAppInstanceStore } from "@/artifacts/mcpAppInstanceStore.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { removeTaskFromTaskQueryCaches } from "@/store/taskQueryCacheStore.js";
import type { IPlatformService } from "@orvlet/shared";
import { forgetPromptHistoryOfTasks } from "@/lib/promptHistoryStorage.js";
import { purgeLocalStorageResidueSoon } from "@/lib/localStorageResidue.js";
import { clearStartupShellSnapshot } from "@/lib/startupShellSnapshot.js";
import { clearAnswerCardStateOfTask } from "@/visualization/answerCardStateStorage.js";
import { forgetVisualReplyPagesForTask } from "@/lib/visualReplies.js";
import { clearV4ComposerDraft } from "@/v4/composer/composerDraftStore.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { useTaskRestStore } from "@/sidebar-tasks/taskRest.js";
import { resumeWorkspaceKey, useResumeAtResetStore } from "@/sidebar-tasks/resumeAtResetStore.js";

/**
 * Removes a deleted task from the renderer's caches and local storage. With `platform`, the
 * localStorage files are rewritten afterwards so the removed text leaves the disk
 * (specs/task-history-deletion.md, "App window storage").
 */
export function removeTaskFromTaskCaches(
  params: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  },
  platform?: Pick<IPlatformService, "purgeLocalStorageResidue"> | null,
): boolean {
  const store = useOrvletSessionStore.getState();
  const workspaceState = store.getWorkspaceState(params.workspacePath, params.workspaceIdentity);
  if (workspaceState.taskListCache) {
    store.setTaskListCache(
      params.workspacePath,
      workspaceState.taskListCache.filter((task) => task.taskId !== params.taskId),
      params.workspaceIdentity,
    );
  }
  store.removeTaskState(params.workspacePath, params.taskId, params.workspaceIdentity);
  // MCP Apps of the deleted task (specs/mcp-apps.md, row 1538): open mounts turn stale, and staged
  // context and instance state are dropped. The workspace identity rule applies.
  mcpAppInstanceStore.revoke(
    { workspaceKey: params.workspaceIdentity?.trim() || params.workspacePath, taskId: params.taskId },
    "The task was deleted",
  );
  // Prompts sent to the deleted task leave composer recall (specs/task-history-deletion.md).
  forgetPromptHistoryOfTasks([params.taskId]);
  // And its unsent draft.
  clearV4ComposerDraft(params.workspacePath, params.workspaceIdentity, params.taskId);
  // And the values the user set in its answer cards.
  clearAnswerCardStateOfTask(params.workspaceIdentity?.trim() || params.workspacePath, params.taskId);
  // And the sandboxed pages its visual-reply cards handed to open tabs (row 3212); the page text
  // itself goes with the task's stored transcript.
  forgetVisualReplyPagesForTask(params.taskId);
  // A deleted task is not resting: its Settled/snoozed entry and a pending Resume-at-reset
  // continuation leave with it (row 3212).
  useTaskRestStore.getState().setEntry(buildTaskEntityKey(params), undefined);
  useResumeAtResetStore.getState().cancel(resumeWorkspaceKey(params.workspacePath, params.workspaceIdentity), params.taskId);
  // The cached startup shell may show the task's name.
  clearStartupShellSnapshot();
  purgeLocalStorageResidueSoon(platform);
  return removeTaskFromTaskQueryCaches(params);
}
