/**
 * Conversation export requests (specs/conversation-export.md). Menus and the command palette ask; the
 * session pane that shows the task owns the rows and answers. A window event keeps callers free of
 * any reference to a pane's projection store.
 */
import { toast } from "@/components/ui/toast.js";

export type ConversationExportAction = "copyMarkdown" | "export";

export interface ConversationExportRequest {
  taskId: string;
  action: ConversationExportAction;
}

const CONVERSATION_EXPORT_EVENT = "orvlet:conversation-export";

/** Returns false when no pane handled the request (task not open), so the caller can explain. */
export function requestConversationExport(request: ConversationExportRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(CONVERSATION_EXPORT_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addConversationExportListener(
  taskId: string,
  listener: (action: ConversationExportAction) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>)
      .detail as Partial<ConversationExportRequest> | null;
    if (!detail || detail.taskId !== taskId) return;
    if (detail.action !== "copyMarkdown" && detail.action !== "export") return;
    // One pane answers; split panes showing the same task do not export twice.
    if (event.defaultPrevented) return;
    event.preventDefault();
    listener(detail.action);
  };
  window.addEventListener(CONVERSATION_EXPORT_EVENT, handler);
  return () => window.removeEventListener(CONVERSATION_EXPORT_EVENT, handler);
}

/** Menu and command palette entry: asks the pane showing the task, or explains that it must be open. */
export function requestConversationExportOrExplain(
  taskId: string,
  action: "copyMarkdown" | "export",
  intl: { formatMessage: (descriptor: { id: string }) => string },
): void {
  if (!requestConversationExport({ taskId, action })) {
    toast(intl.formatMessage({ id: "conversationExport.openTaskFirst" }));
  }
}
