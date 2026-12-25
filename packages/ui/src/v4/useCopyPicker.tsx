/**
 * `/copy` for the task a session pane shows (specs/conversation-actions.md, "Copy picker"). The
 * pane that owns the rows opens the picker on the latest assistant message; nothing is copied until
 * the user chooses a part and a format.
 */
import { useEffect, useState, type ReactNode } from "react";
import { toast } from "@/components/ui/toast.js";
import type { ConversationProjectionStore } from "@/v4/conversationProjectionStore.js";
import { lastAssistantText } from "./assistantCopyPicker.js";
import { CopyPickerDialog } from "./CopyPickerDialog.js";
import { COPY_PICKER_EVENT } from "./copyPickerRequests.js";

export function useCopyPicker(input: {
  sessionId: string | null;
  store: Pick<ConversationProjectionStore, "readAllRowsForExport"> | null;
}): ReactNode {
  const { sessionId, store } = input;
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (!sessionId || !store || typeof window === "undefined") return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ taskId?: string }>).detail;
      if (detail?.taskId !== sessionId || event.defaultPrevented) return;
      event.preventDefault();
      void store.readAllRowsForExport().then((rows) => {
        const last = rows ? lastAssistantText(rows as ReadonlyArray<{ kind: string; text?: unknown }>) : null;
        if (!last) toast("There is no reply to copy yet.");
        else setText(last);
      });
    };
    window.addEventListener(COPY_PICKER_EVENT, handler);
    return () => window.removeEventListener(COPY_PICKER_EVENT, handler);
  }, [sessionId, store]);
  if (text === null) return null;
  return <CopyPickerDialog text={text} open onOpenChange={(open) => (open ? undefined : setText(null))} />;
}
