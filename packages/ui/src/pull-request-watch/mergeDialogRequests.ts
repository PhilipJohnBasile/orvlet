// Asks the window's PullRequestWatchCoordinator to show its merge confirmation for one watch
// (specs/pull-request-watch.md "Auto-merge", specs/agent-manager.md "Board"). A window event, so
// callers hold no watch state and have no merge path of their own.

const MERGE_DIALOG_EVENT = "orvlet:pull-request-merge-dialog";

/** Returns true when the coordinator showed (or already shows) the confirmation for this watch. */
export function requestPullRequestMergeDialog(watchId: string): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(MERGE_DIALOG_EVENT, { detail: watchId, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addPullRequestMergeDialogListener(listener: (watchId: string) => boolean): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    if (event.defaultPrevented) return;
    const watchId = (event as CustomEvent<unknown>).detail;
    if (typeof watchId !== "string" || !watchId) return;
    if (listener(watchId)) event.preventDefault();
  };
  window.addEventListener(MERGE_DIALOG_EVENT, handler);
  return () => window.removeEventListener(MERGE_DIALOG_EVENT, handler);
}
