/**
 * Publish requests (specs/publishing.md). Menus, the command palette and `/share` ask; the session
 * pane showing the task owns the rows and opens the Publish dialog.
 */
import { toast } from "@/components/ui/toast.js";

export const PUBLISH_CONVERSATION_EVENT = "orvlet:publish-conversation";

/** Returns false when no pane showed the task. */
export function requestPublishConversation(taskId: string): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(PUBLISH_CONVERSATION_EVENT, { detail: { taskId }, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function requestPublishConversationOrExplain(taskId: string): void {
  if (!requestPublishConversation(taskId)) toast("Open the task first to publish it.");
}
