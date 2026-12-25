/**
 * The source records for the number trace of one answer (specs/number-trace.md): the user's real messages
 * and the text output of the tool calls that finished before the answer, from this turn and the turns
 * before it in the loaded part of the task. Pure.
 */
import { withoutPrivateShellRows } from "@orvlet/shared";
import type { NumberTraceSource } from "@orvlet/shared/number-trace";
import type { AssistantTextRow, ConversationRow, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { summarizeToolCall } from "@/lib/conversationExport.js";

/** Longest tool output read as a source; the rest of a longer record counts as truncated. */
export const NUMBER_TRACE_MAX_SOURCE_CHARS = 200_000;
/** Most records read for one answer: the latest ones win. */
export const NUMBER_TRACE_MAX_SOURCES = 60;

function toolLabel(row: ToolCallRow): string {
  const subject = summarizeToolCall(row);
  return subject ? `${row.toolName} ${subject}` : row.toolName;
}

/**
 * Sources visible to `answer`: real user messages and finished tool calls before it. When earlier rows are
 * not loaded, or more records exist than are read, a marker source says so and the trace reports truncation.
 */
export function collectNumberSources(
  rows: readonly ConversationRow[],
  answer: AssistantTextRow,
  options: { olderHistoryUnloaded?: boolean } = {},
): NumberTraceSource[] {
  const found: NumberTraceSource[] = [];
  for (const row of withoutPrivateShellRows([...rows]).sort((a, b) => a.rowId - b.rowId)) {
    if (row.rowId >= answer.rowId) break;
    if (row.kind === "userInput" && row.origin === "realUser" && row.text.trim()) {
      found.push({ id: "", kind: "user", label: "Your message", text: row.text });
    } else if (row.kind === "toolCall" && row.status === "success" && row.output?.text) {
      const tooLong = row.output.text.length > NUMBER_TRACE_MAX_SOURCE_CHARS;
      found.push({
        id: "",
        kind: "tool",
        label: toolLabel(row),
        text: tooLong ? row.output.text.slice(0, NUMBER_TRACE_MAX_SOURCE_CHARS) : row.output.text,
        ...(tooLong || row.output.truncated ? { truncated: true } : {}),
      });
    }
  }
  const dropped = Math.max(0, found.length - NUMBER_TRACE_MAX_SOURCES);
  const kept = found.slice(dropped);
  const sources = kept.map((source, index) => ({ ...source, id: `s${index + 1}` }));
  if (dropped > 0 || options.olderHistoryUnloaded) {
    const marked = sources.at(-1);
    // Truncation is a property of the whole source set: mark one record so the trace says "cut short".
    if (marked) sources[sources.length - 1] = { ...marked, truncated: true };
  }
  return sources;
}
