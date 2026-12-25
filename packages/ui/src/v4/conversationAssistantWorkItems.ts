import type { ConversationRow, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  isExecuteToolCall,
  isExploreToolCall,
  isShellToolCallAwaitingCommand,
} from "@/lib/exploreToolCall.js";
import { resolveWebToolKind } from "@/ToolCallBlocks/renderers/webResults.js";
import { resolveToolCallIdentity } from "@/lib/toolIdentity.js";
import {
  isConversationReasoningRowVisible,
  type ConversationReasoningVisibility,
} from "@/v4/conversationRowContext.js";
import type { AssistantWorkRow } from "@/v4/conversationTurnRenderUnits.js";
import { toolCallRowToLegacyNode } from "@/v4/toolCallRowAdapter.js";
import {
  ENABLE_CUA_TOOL_CALL_GROUPING,
  prepareCuaGroups,
  type ConversationCuaGroupRenderItem,
} from "@/v4/conversationCuaGroups.js";
import { isExternalChildToolRow } from "@/v4/ExternalChildListCard.js";
import { pairSubagentRows } from "@/v4/conversationSubagentPairing.js";
import { isOrchestrationToolName } from "@/v4/orchestrationGroups.js";
import {
  getAssistantSummaryItemLastRowId,
  type ConversationAssistantWorkRenderItem,
} from "@/v4/assistantSummaryGroups.js";

export {
  foldConsecutiveSummaryGroups,
  getActiveAssistantSummaryItem,
  getAssistantSummaryItemFirstRowId,
  getAssistantSummaryItemLastRowId,
  getAssistantSummaryToolCategory,
  groupConsecutiveAssistantSummaries,
  isAssistantSummaryItemActive,
  isSummaryEligibleWorkItem,
  type AssistantSummaryToolCategory,
  type AssistantWorkSummaryGroup,
  type ConsecutiveSummaryGroupWorkItem,
  type ConversationAssistantWorkGroupedItem,
  type ConversationAssistantWorkRenderItem,
} from "@/v4/assistantSummaryGroups.js";

export {
  computeAssistantSummaryStatistics,
  formatAssistantSummaryStatistics,
  getAssistantSummaryChangeFiles,
  getAssistantSummaryIconItem,
  normalizeSummaryFilePath,
  type AssistantSummaryStatistics,
  type FormatAssistantSummaryStatisticsOptions,
} from "@/v4/assistantSummaryStatistics.js";

export const ENABLE_EXPLORE_TOOL_CALL_GROUPING = true;
export { ENABLE_CUA_TOOL_CALL_GROUPING } from "@/v4/conversationCuaGroups.js";
export const ENABLE_TERMINAL_TOOL_CALL_GROUPING = true;
export const ENABLE_CHANGES_TOOL_CALL_GROUPING = false;

export interface ConversationAssistantWorkRenderOptions {
  stageTailIsRunning?: boolean;
  enableCuaGrouping?: boolean;
  enableExploreGrouping?: boolean;
  enableTerminalGrouping?: boolean;
  enableChangesGrouping?: boolean;
}

const isToolCallRow = (row: AssistantWorkRow): row is ToolCallRow => row.kind === "toolCall";

interface CachedToolCallClassification {
  isExplore: boolean;
  isExecute: boolean;
  isChange: boolean;
  deferUnclassifiedShell: boolean;
}

const toolCallClassificationByRow = new WeakMap<ToolCallRow, CachedToolCallClassification>();

function getToolCallClassification(row: ToolCallRow): CachedToolCallClassification {
  const cached = toolCallClassificationByRow.get(row);
  if (cached !== undefined) return cached;

  const externalChild = isExternalChildToolRow(row);
  const legacyNode = toolCallRowToLegacyNode(row);
  const toolCall = legacyNode.toolCall;
  const isExplore =
    !externalChild &&
    resolveWebToolKind(row.toolName) === null &&
    row.status !== "error" &&
    row.status !== "cancelled" &&
    isExploreToolCall({ kind: toolCall.kind, input: toolCall.input });
  const isExecute =
    !externalChild && isExecuteToolCall({ kind: toolCall.kind, input: toolCall.input });
  const isChange = !externalChild && resolveToolCallIdentity(toolCall).family === "file-write";
  const deferUnclassifiedShell =
    (row.status === "inputStreaming" || row.status === "running") &&
    isShellToolCallAwaitingCommand({ kind: toolCall.kind, input: toolCall.input });

  const classification: CachedToolCallClassification = {
    isExplore,
    isExecute,
    isChange,
    deferUnclassifiedShell,
  };
  toolCallClassificationByRow.set(row, classification);
  return classification;
}

function isExploreToolCallRow(row: AssistantWorkRow): row is ToolCallRow {
  return isToolCallRow(row) && getToolCallClassification(row).isExplore;
}

function isExecuteToolCallRow(row: AssistantWorkRow): row is ToolCallRow {
  return isToolCallRow(row) && getToolCallClassification(row).isExecute;
}

function isChangesToolCallRow(row: AssistantWorkRow): row is ToolCallRow {
  return isToolCallRow(row) && getToolCallClassification(row).isChange;
}

function isOrchestrationToolCallRow(row: AssistantWorkRow | ConversationCuaGroupRenderItem): row is ToolCallRow {
  if (row.kind !== "toolCall" || isExternalChildToolRow(row)) return false;
  return isOrchestrationToolName(row.toolName);
}

function shouldDeferUnclassifiedShellToolCall(row: AssistantWorkRow): boolean {
  return isToolCallRow(row) && getToolCallClassification(row).deferUnclassifiedShell;
}

function resolveGroupStageStatus(
  rows: readonly ToolCallRow[],
  stageTailIsRunning: boolean,
): string {
  if (stageTailIsRunning) return "in_progress";
  return rows.some((row) => row.status === "cancelled") ? "stopped" : "completed";
}

function buildExploreGroup(rows: ToolCallRow[], stageTailIsRunning: boolean) {
  const firstRow = rows[0]!;
  const childToolCalls = rows.map(toolCallRowToLegacyNode);

  return {
    kind: "exploreGroup" as const,
    key: `explore:${firstRow.rowId}`,
    rowId: firstRow.rowId,
    rows,
    node: {
      toolCall: {
        toolId: `explore:${firstRow.toolCallId}`,
        toolName: "Explore",
        kind: "Explore",
        title: "Explore",
        input: {},
        status: resolveGroupStageStatus(rows, stageTailIsRunning),
        startedAt: typeof firstRow.startedAt === "number" ? firstRow.startedAt : undefined,
      },
      childToolCalls,
    },
  };
}

function buildExecuteGroup(rows: ToolCallRow[], stageTailIsRunning: boolean) {
  const firstRow = rows[0]!;
  return {
    kind: "executeGroup" as const,
    key: `execute:${firstRow.rowId}`,
    rowId: firstRow.rowId,
    rows,
    node: {
      toolCall: {
        toolId: `execute:${firstRow.toolCallId}`,
        toolName: "ExecuteGroup",
        kind: "executeGroup",
        title: "Execute",
        input: {},
        status: resolveGroupStageStatus(rows, stageTailIsRunning),
        startedAt: typeof firstRow.startedAt === "number" ? firstRow.startedAt : undefined,
      },
      childToolCalls: rows.map(toolCallRowToLegacyNode),
    },
  };
}

function buildChangesGroup(rows: ToolCallRow[], stageTailIsRunning: boolean) {
  const firstRow = rows[0]!;
  return {
    kind: "changesGroup" as const,
    key: `changes:${firstRow.rowId}`,
    rowId: firstRow.rowId,
    rows,
    node: {
      toolCall: {
        toolId: `changes:${firstRow.toolCallId}`,
        toolName: "ChangesGroup",
        kind: "changesGroup",
        title: "Changes",
        input: {},
        status: stageTailIsRunning ? "in_progress" : "completed",
      },
      childToolCalls: rows.map(toolCallRowToLegacyNode),
    },
  };
}

function buildOrchestrationGroup(rows: ToolCallRow[], stageTailIsRunning: boolean) {
  const firstRow = rows[0]!;
  return {
    kind: "orchestrationGroup" as const,
    key: `orchestration:${firstRow.rowId}`,
    rowId: firstRow.rowId,
    rows,
    node: {
      toolCall: {
        toolId: `orchestration:${firstRow.toolCallId}`,
        toolName: "OrchestrationGroup",
        kind: "orchestrationGroup",
        title: "Orchestration",
        input: {},
        status: stageTailIsRunning ? "in_progress" : resolveGroupStageStatus(rows, false),
        startedAt: typeof firstRow.startedAt === "number" ? firstRow.startedAt : undefined,
      },
      childToolCalls: rows.map(toolCallRowToLegacyNode),
    },
  };
}

function collectConsecutiveToolRows(
  rows: readonly (AssistantWorkRow | ConversationCuaGroupRenderItem)[],
  startIndex: number,
  predicate: (row: AssistantWorkRow | ConversationCuaGroupRenderItem) => row is ToolCallRow,
): { groupRows: ToolCallRow[]; nextIndex: number } {
  const first = rows[startIndex] as ToolCallRow;
  const groupRows: ToolCallRow[] = [first];
  let nextIndex = startIndex + 1;
  while (nextIndex < rows.length) {
    const candidate = rows[nextIndex];
    if (!candidate || !predicate(candidate)) break;
    groupRows.push(candidate);
    nextIndex += 1;
  }
  return { groupRows, nextIndex };
}

function isNonCuaExploreRow(
  row: AssistantWorkRow | ConversationCuaGroupRenderItem,
): row is ToolCallRow {
  return row.kind !== "cuaGroup" && isExploreToolCallRow(row);
}

function isNonCuaExecuteRow(
  row: AssistantWorkRow | ConversationCuaGroupRenderItem,
): row is ToolCallRow {
  return row.kind !== "cuaGroup" && isExecuteToolCallRow(row);
}

function isNonCuaChangesRow(
  row: AssistantWorkRow | ConversationCuaGroupRenderItem,
): row is ToolCallRow {
  return row.kind !== "cuaGroup" && isChangesToolCallRow(row);
}

function isNonCuaExternalChildRow(
  row: AssistantWorkRow | ConversationCuaGroupRenderItem,
): row is ToolCallRow {
  return row.kind !== "cuaGroup" && isToolCallRow(row) && isExternalChildToolRow(row);
}

export function buildAssistantWorkRenderItems(
  rows: readonly AssistantWorkRow[],
  reasoningVisibility: ConversationReasoningVisibility,
  options?: ConversationAssistantWorkRenderOptions,
): ConversationAssistantWorkRenderItem[] {
  const items: ConversationAssistantWorkRenderItem[] = [];
  const enableExploreGrouping = options?.enableExploreGrouping ?? ENABLE_EXPLORE_TOOL_CALL_GROUPING;
  const enableCuaGrouping = options?.enableCuaGrouping ?? ENABLE_CUA_TOOL_CALL_GROUPING;
  const enableTerminalGrouping =
    options?.enableTerminalGrouping ?? ENABLE_TERMINAL_TOOL_CALL_GROUPING;
  const enableChangesGrouping = options?.enableChangesGrouping ?? ENABLE_CHANGES_TOOL_CALL_GROUPING;
  const stageTailIsRunning = options?.stageTailIsRunning === true;
  const visibleRows = rows.filter((row) => {
    if (row.kind === "reasoning") {
      // Suppress zero-text / whitespace-only streaming reasoning shells so marathon-thinking
      // or looped models never flash empty <think> rows before the first thought token arrives.
      if (row.state === "streaming" && row.text.trim().length === 0) {
        return false;
      }
      if (!isConversationReasoningRowVisible(row.rowId, reasoningVisibility)) {
        return false;
      }
    }
    return !shouldDeferUnclassifiedShellToolCall(row);
  });
  const { subagentByAgentToolRowId, claimedSubagentRowIds } = pairSubagentRows(visibleRows);
  const preparedRows = prepareCuaGroups(visibleRows, enableCuaGrouping, stageTailIsRunning);
  let index = 0;

  while (index < preparedRows.length) {
    const row = preparedRows[index];
    if (!row) {
      index += 1;
      continue;
    }
    if (row.kind === "cuaGroup") {
      items.push(row);
      index += 1;
      continue;
    }
    if (row.kind === "subagent" && claimedSubagentRowIds.has(row.rowId)) {
      index += 1;
      continue;
    }
    if (isToolCallRow(row) && isExternalChildToolRow(row)) {
      const { groupRows, nextIndex } = collectConsecutiveToolRows(
        preparedRows,
        index,
        isNonCuaExternalChildRow,
      );
      items.push({ kind: "externalChildList", key: `external-children:${row.rowId}`, rowId: row.rowId, rows: groupRows });
      index = nextIndex;
      continue;
    }
    if (isToolCallRow(row)) {
      const pairedSubagent = subagentByAgentToolRowId.get(row.rowId);
      if (pairedSubagent) {
        items.push({ kind: "agentToolCall", key: `agent:${row.rowId}`, row, subagentRow: pairedSubagent });
        index += 1;
        continue;
      }
    }

    // Consecutive app-control calls fold into one orchestration summary (row 3216).
    if (isOrchestrationToolCallRow(row)) {
      const { groupRows, nextIndex } = collectConsecutiveToolRows(
        preparedRows,
        index,
        isOrchestrationToolCallRow,
      );
      if (groupRows.length > 1) {
        items.push(buildOrchestrationGroup(groupRows, stageTailIsRunning && nextIndex === preparedRows.length));
        index = nextIndex;
        continue;
      }
    }

    const pushGroupedOrSingle = (
      predicate: (candidate: AssistantWorkRow | ConversationCuaGroupRenderItem) => candidate is ToolCallRow,
      buildGroup: (groupRows: ToolCallRow[], tailRunning: boolean) => ConversationAssistantWorkRenderItem,
    ) => {
      const { groupRows, nextIndex } = collectConsecutiveToolRows(preparedRows, index, predicate);
      index = nextIndex;
      if (groupRows.length === 1) {
        const singleRow = groupRows[0]!;
        items.push({ kind: "row", key: `row:${singleRow.rowId}`, row: singleRow });
      } else {
        items.push(buildGroup(groupRows, stageTailIsRunning && nextIndex === preparedRows.length));
      }
    };

    if (isExploreToolCallRow(row)) {
      if (enableExploreGrouping) {
        pushGroupedOrSingle(isNonCuaExploreRow, buildExploreGroup);
      } else {
        items.push({ kind: "row", key: `row:${row.rowId}`, row });
        index += 1;
      }
      continue;
    }
    if (enableChangesGrouping && isChangesToolCallRow(row)) {
      pushGroupedOrSingle(isNonCuaChangesRow, buildChangesGroup);
      continue;
    }
    if (enableTerminalGrouping && isExecuteToolCallRow(row)) {
      pushGroupedOrSingle(isNonCuaExecuteRow, buildExecuteGroup);
      continue;
    }
    items.push({ kind: "row", key: `row:${row.rowId}`, row });
    index += 1;
  }

  return items;
}

/**
 * Returns the rowId of the last visible assistant work item in a turn so `ConsecutiveSummaryGroup`
 * can distinguish open-ended streaming tail groups from structurally closed historical groups.
 */
export function getAssistantSummaryTailRowId(
  rows: readonly ConversationRow[],
  visibility: ConversationReasoningVisibility,
  options?: ConversationAssistantWorkRenderOptions,
): number | undefined {
  if (rows.at(-1)?.kind === "userInput") return undefined;
  const workRows = rows.filter(
    (row): row is AssistantWorkRow => row.kind !== "turnHeader" && row.kind !== "userInput",
  );
  const lastItem = buildAssistantWorkRenderItems(workRows, visibility, options).at(-1);
  return lastItem ? getAssistantSummaryItemLastRowId(lastItem) : undefined;
}
