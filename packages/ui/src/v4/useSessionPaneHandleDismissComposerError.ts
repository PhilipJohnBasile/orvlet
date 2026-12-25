// Dismiss-composer-error handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only clears the current
// composer error surface; no other pane state is written.
import { useCallback, type Dispatch, type SetStateAction } from "react";

export interface SessionPaneHandleDismissComposerErrorInput {
  draftModelReadinessError: unknown;
  dismissDraftModelReadinessError: () => void;
  sendSubmissionError: unknown;
  setSendSubmissionError: (value: null) => void;
  controlLastErrorKey: string | null;
  setDismissedErrorKeys: Dispatch<SetStateAction<readonly string[]>>;
}

export function useSessionPaneHandleDismissComposerError({
  draftModelReadinessError,
  dismissDraftModelReadinessError,
  sendSubmissionError,
  setSendSubmissionError,
  controlLastErrorKey,
  setDismissedErrorKeys,
}: SessionPaneHandleDismissComposerErrorInput) {
  const handleDismissComposerError = useCallback(() => {
    if (draftModelReadinessError) {
      dismissDraftModelReadinessError();
      return;
    }
    if (sendSubmissionError) {
      setSendSubmissionError(null);
      return;
    }
    if (!controlLastErrorKey) return;
    // v4 control.lastError It is a project fact, simply closed banner No change of projection.
    // Here only record the current error fingerprint and avoid the next time render Repeat the same mistake immediately; new mistakes at/message The change will continue to be shown.
    setDismissedErrorKeys((keys) =>
      keys.includes(controlLastErrorKey) ? keys : [...keys.slice(-19), controlLastErrorKey],
    );
  }, [
    controlLastErrorKey,
    dismissDraftModelReadinessError,
    draftModelReadinessError,
    sendSubmissionError,
  ]);
  return { handleDismissComposerError };
}
