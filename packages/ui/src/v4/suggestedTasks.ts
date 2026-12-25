// Suggested-task chips (specs/suggested-tasks.md): which suggestions a turn shows. Pure.
import type { SuggestedTaskRecord } from "@orvlet/shared";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";

export const SUGGEST_TASK_TOOL_NAME = "SuggestTask";

/**
 * The turn of every SuggestTask call, from the unfiltered rows, so chips stay under their turn in
 * every transcript view.
 */
export function mapSuggestTaskCallsToTurns(
  rows: readonly ConversationRow[],
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    if (row.kind === "toolCall" && row.toolName === SUGGEST_TASK_TOOL_NAME) {
      map.set(row.toolCallId, row.turnId);
    }
  }
  return map;
}

/** Suggestions created in this turn, oldest first; dismissed ones are hidden. */
export function selectTurnSuggestions(
  turnId: string,
  turnByToolCallId: ReadonlyMap<string, string>,
  suggestions: readonly SuggestedTaskRecord[],
): SuggestedTaskRecord[] {
  return suggestions.filter(
    (entry) => entry.status !== "dismissed" && turnByToolCallId.get(entry.toolCallId) === turnId,
  );
}
