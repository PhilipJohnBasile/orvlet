// "Fix in Checks" (specs/pull-request-watch.md, "Fix in Checks"): puts the failing checks' draft into
// the task's composer, unsent. Without an open composer for that task it goes to the new-task draft.
import { dispatchComposerAppend } from "@/v4/composer/composerQuoteInsert.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";

export function sendTextToTaskComposer(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId?: string | null;
  text: string;
}): "composer" | "draft" {
  const { workspacePath, workspaceIdentity, taskId, text } = params;
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  if (taskId && dispatchComposerAppend({ targetSessionId: taskId, workspaceKey, markdown: text })) return "composer";
  useOrvletSessionStore.getState().requestComposerTextInsert(workspacePath, text, workspaceIdentity);
  return "draft";
}
