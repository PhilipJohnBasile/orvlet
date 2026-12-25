// The text the Host indexes for a task's search (specs/session-search.md). SearchSessions shows
// snippets of it to models, so private `!!` rows are left out (specs/composer-context-references.md).
import {
  getOrvletUserVisibleMessages,
  modelVisibleMessages,
  type OrvletMessagePart,
  type OrvletSessionStateSnapshot,
} from "@orvlet/shared";

const TASK_SEARCH_TEXT_MAX_CHARS = 200_000;
/** Row 2500: a completed tool result is indexed up to this many characters (specs/session-search.md, "Tool results"). */
export const TASK_SEARCH_TOOL_OUTPUT_MAX_CHARS = 2_000;

// Global session search only the default chat body of the index, not the process of thinking, tool Call and compaction the overlapping area.
// assistant of parts There may be both historical and historical latest This is only the last part text part,
// and UI The range displayed after the default cohort is consistent.
export function buildSearchableTextFromSnapshot(snapshot: OrvletSessionStateSnapshot): string {
  const parts: string[] = [];
  let total = 0;
  // /goal Automatic running will take the inside system-reminder as runtime user turn the sustainability;
  // This content is model-only Entrance, not user visible query, You cannot write in the side bar search for the original text.
  // Private `!!` rows are never indexed: SearchSessions shows snippets of this text to models
  // (specs/composer-context-references.md).
  for (const message of getOrvletUserVisibleMessages(modelVisibleMessages(snapshot.messages), {
    target: snapshot.projection.target,
  })) {
    const textParts = message.parts.filter(
      (part): part is Extract<OrvletMessagePart, { type: "text" }> => part.type === "text",
    );
    const chosen = message.info.role === "assistant" ? textParts.slice(-1) : textParts;
    const pieces = chosen.map((part) => part.text.trim());
    for (const part of message.parts) {
      if (part.type !== "tool" || part.state.status !== "completed") continue;
      pieces.push(part.state.output.trim().slice(0, TASK_SEARCH_TOOL_OUTPUT_MAX_CHARS));
    }
    for (const content of pieces) {
      if (!content) {
        continue;
      }
      parts.push(content);
      total += content.length;
      if (total >= TASK_SEARCH_TEXT_MAX_CHARS) {
        break;
      }
    }
    if (total >= TASK_SEARCH_TEXT_MAX_CHARS) {
      break;
    }
  }
  // Key business logic: limit cuts, avoiding long tasks tasks-index.sqlite Expand to affect the start and list queries.
  return parts.join("\n").slice(0, TASK_SEARCH_TEXT_MAX_CHARS);
}
