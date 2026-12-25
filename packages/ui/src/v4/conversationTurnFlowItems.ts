import type {
  AssistantTextRow,
  ConversationRow,
  TurnHeaderRow,
  UserInputRow,
} from "@orvlet/shared/orvlet-protocol-v4";
import { ANSWER_CARD_TOOL_NAME } from "@orvlet/shared/answer-card-tool";
import {
  EXTERNAL_AGENT_CHILD_TOOL_NAME,
  isExternalAgentChildRecordInput,
} from "@orvlet/shared/external-agent-children";
import { PREVIEW_MOCKUP_TOOL_NAME } from "@orvlet/shared/mockup-preview";
import { isPinnedGeneratedMediaToolRow } from "@/lib/generatedMediaTools.js";
import { isInlineVisualReplyToolRow } from "@/lib/visualReplies.js";
import type { ConversationCuaGroupRenderItem } from "@/v4/conversationCuaGroups.js";

export type AssistantWorkRow = Exclude<ConversationRow, TurnHeaderRow | UserInputRow>;

export type ConversationTurnFlowItem =
  | { kind: "userInput"; row: UserInputRow }
  | { kind: "assistantHistory"; rows: AssistantWorkRow[] }
  | { kind: "assistantText"; row: AssistantTextRow; latest: boolean }
  | { kind: "assistantWork"; rows: AssistantWorkRow[] }
  | ConversationCuaGroupRenderItem;

function isUserInputRow(row: ConversationRow): row is UserInputRow {
  return row.kind === "userInput";
}

function isAssistantTextRow(row: ConversationRow): row is AssistantTextRow {
  return row.kind === "assistantText";
}

function isAssistantWorkRow(row: ConversationRow): row is AssistantWorkRow {
  return row.kind !== "turnHeader" && row.kind !== "userInput";
}

/**
 * Rows that stay visible outside the collapsed "Worked for" group: a switch to a fallback model
 * (specs/provider-neutral-models.md "Model fallback") explains who answered, and a request repeated
 * without the images its model rejected ("Images a model rejects") explains what the model saw, so
 * they are shown before the group instead of inside it.
 */
export function isPinnedOutsideWorkHistory(row: AssistantWorkRow): boolean {
  // A card the answer shows through AnswerCard is part of the answer, not of the work behind it
  // (specs/intelligent-answers.md, "Constrained card generation"); a refused call stays in the group.
  // The same holds for the before/after card of PreviewMockup (specs/mockup-preview.md), shown once the call succeeded.
  // External-agent child work (specs/external-agents.md, row 3103) renders its own collapsible read-only child list under the parent task.
  if (row.kind === "toolCall")
    return (
      row.toolName === EXTERNAL_AGENT_CHILD_TOOL_NAME ||
      isExternalAgentChildRecordInput(row.input) ||
      (row.toolName === ANSWER_CARD_TOOL_NAME && row.status !== "error" && row.status !== "cancelled") ||
      (row.toolName === PREVIEW_MOCKUP_TOOL_NAME && row.status === "success") ||
      isInlineVisualReplyToolRow(row) ||
      isPinnedGeneratedMediaToolRow(row)
    );
  // A stream rule notice (specs/stream-rules.md) explains why the answer was regenerated.
  return (
    row.kind === "timelineMarker" &&
    (row.marker.type === "modelFallback" ||
      row.marker.type === "taskBudgetStopped" ||
      row.marker.type === "imagesOffloaded" ||
      // A failed session resume is a notice about the turn, never folded into its work (row 3227).
      row.marker.type === "resumeFallback" ||
      // A folder-trust notice is never folded into the turn's work (row 3115).
      row.marker.type === "folderTrust" ||
      row.marker.type === "videoAnalysis" ||
      row.marker.type === "contextReloaded" ||
      row.marker.type === "workingFolder" ||
      // Full access kept out of an unattended turn is a notice about the run, never folded away.
      row.marker.type === "unattendedFullAccess" ||
      row.marker.type === "decision" ||
      row.marker.type === "streamRuleFired" ||
      // A memory change (specs/agent-memory.md) stays visible so it can be undone.
      row.marker.type === "memoryChanged" ||
      // Memories recalled into the turn (specs/memory-auto-recall.md) explain what the model saw.
      row.marker.type === "memoryRecalled" ||
      // A refusal offers Retry with another model, and a review's outcome explains the answer
      // (specs/model-routing-and-review-loops.md).
      row.marker.type === "modelRefused" ||
      // A reply cut at the output limit offers Continue (specs/output-limit-continue.md).
      row.marker.type === "outputLimit" ||
      row.marker.type === "reviewLoop")
  );
}

function appendGroupedAssistantFlowItem(
  items: ConversationTurnFlowItem[],
  kind: "assistantHistory" | "assistantWork",
  row: AssistantWorkRow,
): void {
  const previous = items.at(-1);
  if (previous?.kind === kind) {
    previous.rows.push(row);
    return;
  }
  items.push({ kind, rows: [row] });
}

export function buildConversationFlowItems(options: {
  orderedRows: readonly ConversationRow[];
  assistantHistoryRows: readonly AssistantWorkRow[];
  assistantFollowingRows: readonly AssistantWorkRow[];
  assistantTailRows: readonly AssistantWorkRow[];
  /** current visual work segment The final exhibition. */
  visibleAssistantTextRow?: AssistantTextRow;
  /** The whole product turn The only to hang action The final text. */
  latestAssistantTextRow?: AssistantTextRow;
  timelineOnly: boolean;
}): ConversationTurnFlowItem[] {
  const historyRowIds = new Set(options.assistantHistoryRows.map((row) => row.rowId));
  const followingRowIds = new Set(options.assistantFollowingRows.map((row) => row.rowId));
  const tailRowIds = new Set(options.assistantTailRows.map((row) => row.rowId));
  const items: ConversationTurnFlowItem[] = [];
  const deferredInlineVisualReplies: AssistantWorkRow[] = [];

  const flushInlineVisualReplies = () => {
    while (deferredInlineVisualReplies.length > 0) {
      appendGroupedAssistantFlowItem(items, "assistantWork", deferredInlineVisualReplies.shift()!);
    }
  };

  for (const row of options.orderedRows) {
    if (isUserInputRow(row)) {
      items.push({ kind: "userInput", row });
      continue;
    }
    if (!isAssistantWorkRow(row)) continue;
    // The Round boundary has been from assistant flow dissolved assistantTailRows; If you add it back
    // flowItems, renderer It will render it in time-to-date task cards, files summary Before the message operating bar.
    // It is only true flow; boundary by TurnGroup in all turn-local associated UI The unification ends.
    if (tailRowIds.has(row.rowId)) continue;
    if (
      isAssistantTextRow(row) &&
      (row.rowId === options.visibleAssistantTextRow?.rowId || !historyRowIds.has(row.rowId)) &&
      !followingRowIds.has(row.rowId) &&
      !tailRowIds.has(row.rowId) &&
      !options.timelineOnly
    ) {
      if (row.rowId === options.visibleAssistantTextRow?.rowId) {
        flushInlineVisualReplies();
      }
      items.push({
        kind: "assistantText",
        row,
        latest: row.rowId === options.latestAssistantTextRow?.rowId,
      });
      continue;
    }
    if (isPinnedOutsideWorkHistory(row) && !historyRowIds.has(row.rowId)) {
      // Inline visual replies sit directly above the assistant's final reply (after collapsed
      // work history) without splitting the "Worked for…" group (specs/visual-replies.md, WS-1C).
      if (isInlineVisualReplyToolRow(row) && !followingRowIds.has(row.rowId) && !options.timelineOnly) {
        deferredInlineVisualReplies.push(row);
        continue;
      }
      // Hoisted before the work group it happened in, so a collapsed group never hides it.
      const historyIndex = items.findIndex((item) => item.kind === "assistantHistory");
      if (historyIndex >= 0) {
        const before = items[historyIndex - 1];
        if (before?.kind === "assistantWork" && before.rows.every(isPinnedOutsideWorkHistory)) {
          before.rows.push(row);
        } else {
          items.splice(historyIndex, 0, { kind: "assistantWork", rows: [row] });
        }
        continue;
      }
    }
    appendGroupedAssistantFlowItem(
      items,
      historyRowIds.has(row.rowId) && !options.timelineOnly ? "assistantHistory" : "assistantWork",
      row,
    );
  }

  flushInlineVisualReplies();

  return items;
}

/** Which assistant messages a turn shows once its work steps are collapsed (specs/transcript-views.md). */
export type CollapsedAnswerMode = "all" | "final";

/** Assistant text items that are not the latest (final) answer of the turn. */
function isIntermediateAssistantText(item: ConversationTurnFlowItem): boolean {
  return item.kind === "assistantText" && !item.latest;
}

/** The toggle is only meaningful when at least one intermediate assistant message exists. */
export function hasIntermediateAssistantText(items: readonly ConversationTurnFlowItem[]): boolean {
  return items.some(isIntermediateAssistantText);
}

/**
 * Assistant text rows folded into the collapsed work history (every assistant message before the final answer that is not shown on its
 * own): "Show all messages" lifts them out in order while the tool steps stay collapsed.
 */
export function historyAssistantTextRows(items: readonly ConversationTurnFlowItem[]): AssistantTextRow[] {
  const rows: AssistantTextRow[] = [];
  for (const item of items) {
    if (item.kind !== "assistantHistory") continue;
    for (const row of item.rows) if (isAssistantTextRow(row) && row.text.trim()) rows.push(row);
  }
  return rows;
}

/** Pure selector: "final" drops every assistant message except the latest; "all" keeps them. */
export function selectFlowItemsForAnswerMode(
  items: readonly ConversationTurnFlowItem[],
  mode: CollapsedAnswerMode,
): ConversationTurnFlowItem[] {
  return mode === "final"
    ? items.filter((item) => !isIntermediateAssistantText(item))
    : [...items];
}
