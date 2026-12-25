/**
 * Opening a worktree as its own project is a Root-level navigation (tabs, recent projects,
 * window activation). The Git pane only asks for it; Root owns the actual open path.
 * The worktree directory is the new task's workspacePath with its own identity (specs/worktrees.md).
 */
export interface OpenWorktreeTaskRequest {
  worktreePath: string;
  /** Text put into the worktree project's new-task draft; never sent (specs/github.md). */
  draftText?: string;
  /** The workspace key of the draft this choice was made from; the worktree's composer continues that draft's machine (row 3065). */
  fromWorkspaceKey?: string;
}

const OPEN_WORKTREE_TASK_EVENT = "orvlet:open-worktree-task";

export function requestOpenWorktreeTask(request: OpenWorktreeTaskRequest): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_WORKTREE_TASK_EVENT, { detail: request }));
}

export function addOpenWorktreeTaskListener(
  listener: (request: OpenWorktreeTaskRequest) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<OpenWorktreeTaskRequest> | null;
    if (!detail || typeof detail.worktreePath !== "string" || !detail.worktreePath.trim()) return;
    listener({
      worktreePath: detail.worktreePath,
      ...(typeof detail.draftText === "string" && detail.draftText.trim() ? { draftText: detail.draftText } : {}),
    });
  };
  window.addEventListener(OPEN_WORKTREE_TASK_EVENT, handler);
  return () => window.removeEventListener(OPEN_WORKTREE_TASK_EVENT, handler);
}
