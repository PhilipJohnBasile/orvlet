// `/worktree` opens its confirmation dialog through the window root, which hosts one dialog for
// every pane (specs/worktrees.md, "Continue a task in a new worktree"). The target is captured here.
export interface ContinueInWorktreeRequest {
  workspacePath: string;
  sessionId: string;
  nextStep?: string;
  /** Ctrl+Shift+B opened the dialog to choose the base branch: focus that picker. */
  focusBaseBranch?: boolean;
}

const CONTINUE_IN_WORKTREE_EVENT = "orvlet:continue-in-worktree";

/** True when a dialog host took the request. */
export function requestContinueInWorktree(request: ContinueInWorktreeRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(CONTINUE_IN_WORKTREE_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addContinueInWorktreeListener(listener: (request: ContinueInWorktreeRequest) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    if (event.defaultPrevented) return;
    const detail = (event as CustomEvent<unknown>).detail as Partial<ContinueInWorktreeRequest> | null;
    if (!detail || typeof detail.workspacePath !== "string" || !detail.workspacePath.trim()) return;
    if (typeof detail.sessionId !== "string" || !detail.sessionId.trim()) return;
    listener({
      workspacePath: detail.workspacePath,
      sessionId: detail.sessionId,
      ...(typeof detail.nextStep === "string" && detail.nextStep.trim() ? { nextStep: detail.nextStep.trim() } : {}),
      ...(detail.focusBaseBranch === true ? { focusBaseBranch: true } : {}),
    });
    event.preventDefault();
  };
  window.addEventListener(CONTINUE_IN_WORKTREE_EVENT, handler);
  return () => window.removeEventListener(CONTINUE_IN_WORKTREE_EVENT, handler);
}
