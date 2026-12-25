// Queue-item delete handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only routes a delete to the
// canceled-item return or the plain removal; no pane state is written.
import { useCallback } from "react";
import { shouldReturnCanceledQueueItemToComposer } from "@/v4/queuedComposerRestore.js";

export interface SessionPaneHandleDeleteQueueItemInput {
  composerDraftStateRef: { current: { hasContent: boolean; busy: boolean } };
  handleReturnCanceledQueueItem: (queueItemId: string) => void;
  removeQueueItem: (queueItemId: string) => void;
}

export function useSessionPaneHandleDeleteQueueItem({
  composerDraftStateRef,
  handleReturnCanceledQueueItem,
  removeQueueItem,
}: SessionPaneHandleDeleteQueueItemInput) {
  // Canceling a queued follow-up (row 1876) puts its text and attachments back in the composer when
  // the composer is free; with a draft in progress it is only removed, so the draft is never replaced.
  const handleDeleteQueueItem = useCallback(
    (queueItemId: string) => {
      if (shouldReturnCanceledQueueItemToComposer(composerDraftStateRef.current)) {
        void handleReturnCanceledQueueItem(queueItemId);
        return;
      }
      removeQueueItem(queueItemId);
    },
    [handleReturnCanceledQueueItem, removeQueueItem],
  );
  return { handleDeleteQueueItem };
}
