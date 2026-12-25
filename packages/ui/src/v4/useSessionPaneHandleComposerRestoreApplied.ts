// Composer-restore-applied handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only clears the matching
// restore request, the queue-edit operation, and marks the follow-up
// applied; no other pane state is written.
import { useCallback, type Dispatch, type SetStateAction } from "react";
import type { ComposerRestoreRequest } from "@/v4/ConversationComposer.js";

export interface SessionPaneHandleComposerRestoreAppliedInput {
  setComposerRestoreRequest: Dispatch<SetStateAction<ComposerRestoreRequest | null>>;
  clearQueueEditOperation: () => void;
  answerFollowUpApplied: (requestId: number) => void;
}

export function useSessionPaneHandleComposerRestoreApplied({
  setComposerRestoreRequest,
  clearQueueEditOperation,
  answerFollowUpApplied,
}: SessionPaneHandleComposerRestoreAppliedInput) {
  const handleComposerRestoreApplied = useCallback(
    (requestId: number) => {
      setComposerRestoreRequest((current) => (current?.requestId === requestId ? null : current));
      clearQueueEditOperation();
      answerFollowUpApplied(requestId);
    },
    [answerFollowUpApplied, clearQueueEditOperation],
  );
  return { handleComposerRestoreApplied };
}
