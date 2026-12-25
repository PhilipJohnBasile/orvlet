// Turn-failure continue action for SessionPane (extracted
// from SessionPane.tsx, row 3494). The memo only bundles the
// continue-after-failure state; no pane state is written.
import { useMemo } from "react";
import type { TurnFailureContinueAction } from "@/v4/TurnFailureNotice.js";

export interface SessionPaneTurnFailureContinueActionInput {
  continueAfterFailureAvailable: boolean;
  continuePending: boolean;
  handleContinueStoppedRun: () => void;
}

export function useSessionPaneTurnFailureContinueAction({
  continueAfterFailureAvailable,
  continuePending,
  handleContinueStoppedRun,
}: SessionPaneTurnFailureContinueActionInput) {
  const turnFailureContinueAction = useMemo<TurnFailureContinueAction>(
    () => ({ available: continueAfterFailureAvailable, busy: continuePending, onContinue: handleContinueStoppedRun }),
    [continueAfterFailureAvailable, continuePending, handleContinueStoppedRun],
  );
  return { turnFailureContinueAction };
}
