/**
 * Copy picker requests (specs/conversation-actions.md, "Copy picker"). `/copy` and the command
 * palette ask; the session pane showing the task owns the rows and opens the picker.
 */
export const COPY_PICKER_EVENT = "orvlet:copy-picker";

/** Returns false when no pane showed the task. */
export function requestCopyPicker(taskId: string): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(COPY_PICKER_EVENT, { detail: { taskId }, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}
