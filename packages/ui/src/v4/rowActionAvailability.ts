// Row-action availability projections for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks read-only,
// side-chat and session presence; no pane state is written.
export interface RowActionAvailabilityInput {
  readOnly: boolean;
  selectionSideChat: boolean;
  sessionId: string | null;
}

export function resolveRowActionAvailability({
  readOnly,
  selectionSideChat,
  sessionId,
}: RowActionAvailabilityInput) {
  const retryActionsEnabled = !readOnly && !selectionSideChat && Boolean(sessionId);
  // fork Availability is fully row.actions.canFork (CLI stable resolver Projects of the judgment; pane Only the order is reversed.
  const forkActionsEnabled = !readOnly && !selectionSideChat && Boolean(sessionId);
  // editUserQuery has been command level of defense latest real user query, and in running
  // before submitting stop barrier again rewind/rerun; UI No more to use completed gate Hide the entire entrance.
  const editActionsEnabled = !readOnly && !selectionSideChat && Boolean(sessionId);
  const isDraft = sessionId === null;
  return { retryActionsEnabled, forkActionsEnabled, editActionsEnabled, isDraft };
}
