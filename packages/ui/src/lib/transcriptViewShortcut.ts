/**
 * Cycle transcript view shortcut (specs/transcript-views.md). The shell asks; only the conversation
 * of that task answers. Returns true when one answered.
 */
const TRANSCRIPT_VIEW_SHORTCUT_EVENT = "orvlet:cycle-transcript-view";

export function requestCycleTranscriptView(taskId: string): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(TRANSCRIPT_VIEW_SHORTCUT_EVENT, {
    detail: { taskId },
    cancelable: true,
  });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addCycleTranscriptViewListener(taskId: string, listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    if (event.defaultPrevented) return;
    const detail = (event as CustomEvent<unknown>).detail as { taskId?: unknown } | null;
    if (!detail || detail.taskId !== taskId) return;
    listener();
    event.preventDefault();
  };
  window.addEventListener(TRANSCRIPT_VIEW_SHORTCUT_EVENT, handler);
  return () => window.removeEventListener(TRANSCRIPT_VIEW_SHORTCUT_EVENT, handler);
}
