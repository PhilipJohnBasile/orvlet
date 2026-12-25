// ============================================================
// Content-aware reduction of large tool output
// (specs/local-model-agent-aids.md "Large tool output", "Content-aware reduced view")
// ============================================================
// A spilled tool result is shown to the model as a reduced view chosen from its content instead of
// a fixed head/tail excerpt: JSON arrays as a table, unified diffs by file and hunk, logs by their
// error, stack-trace and failing-test lines, and search hits grouped by file. Critical lines (every
// error line, stack-trace line, failing-test line and diff hunk header) are kept in the view while
// they fit the critical budget; anything that does not fit is named with its exact line numbers,
// never dropped silently. The exact original stays in the saved file.

import { reduceDiff, isUnifiedDiff } from "./content-reduction/diff.js";
import { parseJsonArray, reduceJsonTable } from "./content-reduction/json-table.js";
import { reduceLog } from "./content-reduction/log.js";
import { isSearchOutput, reduceSearch } from "./content-reduction/search.js";
import {
  isCriticalLogLine,
  splitLines,
  type ToolOutputReducedView,
  type ToolOutputReductionBudget,
  type ToolOutputReductionKind,
} from "./content-reduction/shared.js";

export { isDiffHunkHeader } from "./content-reduction/diff.js";
export { isErrorJsonRow } from "./content-reduction/json-table.js";
export {
  formatLineRanges,
  isCriticalLogLine,
  type ToolOutputReducedView,
  type ToolOutputReductionBudget,
  type ToolOutputReductionKind,
} from "./content-reduction/shared.js";

// --------------------------------------------------------------------------------------------
// Entry point
// --------------------------------------------------------------------------------------------

/** Detects what an output is, for the reduced view. */
export function classifyToolOutput(content: string): ToolOutputReductionKind {
  const trimmed = content.trimStart();
  if ((trimmed.startsWith("[") || trimmed.startsWith("{")) && parseJsonArray(content) !== undefined) {
    return "json-table";
  }
  const lines = splitLines(content);
  if (isUnifiedDiff(lines)) return "diff";
  if (isSearchOutput(lines)) return "search";
  if (lines.some((line) => isCriticalLogLine(line))) return "log";
  return "text";
}

/**
 * The reduced view of `content`. `text` outputs (no structure, no critical line) return an empty
 * view; the caller keeps its head/tail excerpt for those.
 */
export function reduceToolOutput(
  content: string,
  budget: ToolOutputReductionBudget,
): ToolOutputReducedView {
  const kind = classifyToolOutput(content);
  const lines = splitLines(content);
  switch (kind) {
    case "json-table":
      return reduceJsonTable(content, lines.length, budget) ?? reduceLog(lines, budget);
    case "diff":
      return reduceDiff(lines, budget);
    case "search":
      return reduceSearch(lines, budget);
    case "log":
      return reduceLog(lines, budget);
    case "text":
      return { kind: "text", text: "", totalLines: lines.length, keptLines: 0, criticalLines: 0, omittedCriticalLines: 0 };
  }
}

