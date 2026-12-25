// Composer-insert acknowledgement for SessionPane (extracted from
// SessionPane.tsx, row 3494). The handler only clears a preset insert
// request or forwards a positive request id to the external-insert
// acknowledgement; no other pane state is written.
import { useCallback, type Dispatch, type SetStateAction } from "react";

export interface SessionPaneComposerInsertAppliedInput {
  setPresetInsertRequest: Dispatch<SetStateAction<{ requestId: number; text: string } | null>>;
  handleExternalTextInsertApplied: (requestId: number) => void;
}

export function useSessionPaneComposerInsertApplied({
  setPresetInsertRequest,
  handleExternalTextInsertApplied,
}: SessionPaneComposerInsertAppliedInput) {
  const handleComposerInsertApplied = useCallback(
    (requestId: number) => {
      if (requestId < 0) setPresetInsertRequest((current) => (current?.requestId === requestId ? null : current));
      else handleExternalTextInsertApplied(requestId);
    },
    [handleExternalTextInsertApplied],
  );
  return { handleComposerInsertApplied };
}
