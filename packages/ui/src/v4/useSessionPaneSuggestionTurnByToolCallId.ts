// Suggestion-turn-by-tool-call-id projection for SessionPane
// (extracted from SessionPane.tsx, row 3494). The memo only maps the
// current timeline window rows; no pane state is written.
import { useMemo } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { mapSuggestTaskCallsToTurns } from "@/v4/suggestedTasks.js";

export interface SessionPaneSuggestionTurnByToolCallIdInput {
  timelineWindowRows: readonly ConversationRow[] | undefined;
}

export function useSessionPaneSuggestionTurnByToolCallId({
  timelineWindowRows,
}: SessionPaneSuggestionTurnByToolCallIdInput) {
  const suggestionTurnByToolCallId = useMemo(
    () => mapSuggestTaskCallsToTurns(timelineWindowRows ?? []),
    [timelineWindowRows],
  );
  return { suggestionTurnByToolCallId };
}
