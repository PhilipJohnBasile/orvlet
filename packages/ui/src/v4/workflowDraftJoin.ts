import type { ConversationRow, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { WorkflowDraftPosition } from "@/ToolCallBlocks/shared.js";
import {
  isPlainRecord,
  readWorkflowAmendTarget,
} from "@/ToolCallBlocks/renderers/createWorkflowInput.js";
import { isAmendWorkflowToolCall, isCreateWorkflowToolCall } from "@/lib/workflowToolNames.js";

/**
 * Workflow tools → The link table for the draft location (the draft number and whether it has been replaced), the line window is built again
 *
 * The unconfigured script is not a failure: nothing runs, the diagnosis returns the model, the model changes and returns
 * “These two facts are not on a single line, only read from the order; reading is only this place, the card is only the result.
 *
 * The Rules:
 * - Spectrum: tool name, repair and advance drive `run_id`. Create in the creation number, each run The modification of each 1 The number;
 * - The document number: 1 + The same series has been published in the same round (`display.ok === true`)It has not been published since (`ok === false`)The number of lines;
 *   no display The lines (in flow, to be confirmed, rejected, cancelled) are neither counted nor zero; a new round of 1 The number;
 * - Replaced: there are lines behind the spectrum in the window (the same or later wheels are counted).
 *
 * The line window is limited: the text number will be small when the previous few posts are sliding out of the window. the text number is only used to display, no other reader.
 */
export function buildWorkflowDraftByToolCallId(
  rows: readonly ConversationRow[] | undefined,
): ReadonlyMap<string, WorkflowDraftPosition> {
  const byToolCallId = new Map<string, WorkflowDraftPosition>();
  // Spectrum → This is the latest line toolCallId (It is used to mark it as replaced when the next line appears).
  const latestByLineage = new Map<string, string>();
  // "Spectrum + The wheel.”→ The number of successive failures since the last edition.
  const failuresByLineageTurn = new Map<string, number>();

  for (const row of rows ?? []) {
    if (row.kind !== "toolCall") continue;
    const lineage = workflowDraftLineage(row);
    if (lineage === undefined) continue;

    const previous = latestByLineage.get(lineage);
    if (previous !== undefined) {
      const position = byToolCallId.get(previous);
      if (position !== undefined) byToolCallId.set(previous, { ...position, superseded: true });
    }
    latestByLineage.set(lineage, row.toolCallId);

    const turnKey = `${lineage}\u0000${row.turnId}`;
    const failures = failuresByLineageTurn.get(turnKey) ?? 0;
    byToolCallId.set(row.toolCallId, { ordinal: failures + 1, superseded: false });

    const compiled = readCompiled(row);
    if (compiled === false) failuresByLineageTurn.set(turnKey, failures + 1);
    if (compiled === true) failuresByLineageTurn.set(turnKey, 0);
  }
  return byToolCallId;
}

function workflowDraftLineage(row: ToolCallRow): string | undefined {
  if (isAmendWorkflowToolCall(row)) {
    return `amend\u0000${readWorkflowAmendTarget(row.input) ?? ""}`;
  }
  return isCreateWorkflowToolCall(row) ? "create" : undefined;
}

/**
 * This line has not been written:`true` / `false` read display, no display The time is `undefined`.
 * display of canonical The location is `output.display`, The top `display` It is the old-fashioned compatible channel
 * (and `toolCallRowToLegacyNode` The same priority level, the two places of reading once divided, the card and the text number will speak each word).
 */
function readCompiled(row: ToolCallRow): boolean | undefined {
  const display: unknown = row.output?.display ?? row.display;
  if (!isPlainRecord(display) || display.kind !== "create_workflow") return undefined;
  return typeof display.ok === "boolean" ? display.ok : undefined;
}
