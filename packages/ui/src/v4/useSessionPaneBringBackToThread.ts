// Bring-back-to-thread handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only appends the side chat's
// exchanges to the parent thread's composer; no pane state is written.
import { useCallback } from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { collectConversationExportEntries } from "@/lib/conversationExport.js";
import { buildBringBackMarkdown } from "@/lib/sideChatBringBack.js";
import { toast } from "@/components/ui/toast.js";
import { dispatchComposerAppend } from "@/v4/composer/composerQuoteInsert.js";

export interface SessionPaneBringBackToThreadInput {
  snapshotRef: { current: ConversationSnapshot | null };
  rootSessionId: string | undefined;
  workspaceKey: string;
}

export function useSessionPaneBringBackToThread({
  snapshotRef,
  rootSessionId,
  workspaceKey,
}: SessionPaneBringBackToThreadInput) {
  // Row 3199: a side chat can hand its last exchanges back to the thread it came from (nothing is sent).
  const bringBackToThread = useCallback(() => {
    const currentSnapshot = snapshotRef.current;
    if (!rootSessionId || !currentSnapshot) return;
    const entries = collectConversationExportEntries(currentSnapshot.rows.window);
    const markdown = buildBringBackMarkdown(entries, currentSnapshot.meta?.title ?? "");
    if (!markdown) {
      toast("This side chat has nothing to bring back yet.");
      return;
    }
    toast(
      dispatchComposerAppend({ targetSessionId: rootSessionId, workspaceKey, markdown })
        ? "Added to the thread's message box. It goes out with your next message."
        : "Open the thread to bring this back.",
    );
  }, [rootSessionId, workspaceKey]);
  return { bringBackToThread };
}
