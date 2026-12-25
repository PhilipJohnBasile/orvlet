// Continue-after-failure availability for SessionPane
// (extracted from SessionPane.tsx, row 3494). Pure: only
// reshapes the snapshot and composer state; no pane state
// is written.
import { isUsageLimitFailure } from "@orvlet/shared/task-loops";

export interface ContinueAfterFailureAvailableInput {
  sessionId: string | null;
  readOnly: boolean;
  composerHasContent: boolean;
  snapshot: {
    interruption?: unknown;
    control: { canStop?: boolean; lastError?: { code: string; message: string } | null };
    queue: { items: readonly unknown[] };
  } | null | undefined;
}

export function resolveContinueAfterFailureAvailable({ sessionId, readOnly, composerHasContent, snapshot }: ContinueAfterFailureAvailableInput) {
  const continueAfterFailureAvailable =
    !!sessionId &&
    !readOnly &&
    !composerHasContent &&
    !!snapshot &&
    !snapshot.interruption &&
    !snapshot.control.canStop &&
    snapshot.queue.items.length === 0 &&
    !(snapshot.control.lastError && isUsageLimitFailure({ code: snapshot.control.lastError.code, error: snapshot.control.lastError.message }));
  return { continueAfterFailureAvailable };
}
