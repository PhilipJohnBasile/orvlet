import type { SubagentRow, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { TaskChatToolCallTreeNode } from "@/lib/toolCallTree.js";
import { resolveToolCallIdentity } from "@/lib/toolIdentity.js";
import * as workflowToolNames from "@/lib/workflowToolNames.js";
import { resolveWebToolKind } from "@/ToolCallBlocks/renderers/webResults.js";
import type { ConversationCuaGroupRenderItem } from "@/v4/conversationCuaGroups.js";
import type { AssistantWorkRow } from "@/v4/conversationTurnRenderUnits.js";
import { isExternalChildToolRow } from "@/v4/ExternalChildListCard.js";
import { isOrchestrationToolName } from "@/v4/orchestrationGroups.js";
import { toolCallRowToLegacyNode } from "@/v4/toolCallRowAdapter.js";

export type ConversationAssistantWorkRenderItem =
  | {
      kind: "row";
      key: string;
      row: AssistantWorkRow;
    }
  | {
      kind: "exploreGroup";
      key: string;
      rowId: number;
      rows: ToolCallRow[];
      node: TaskChatToolCallTreeNode;
    }
  | ConversationCuaGroupRenderItem
  | {
      kind: "executeGroup";
      key: string;
      rowId: number;
      rows: ToolCallRow[];
      node: TaskChatToolCallTreeNode;
    }
  | {
      kind: "changesGroup";
      key: string;
      rowId: number;
      rows: ToolCallRow[];
      node: TaskChatToolCallTreeNode;
    }
  | {
      kind: "orchestrationGroup";
      key: string;
      rowId: number;
      rows: ToolCallRow[];
      node: TaskChatToolCallTreeNode;
    }
  | {
      kind: "agentToolCall";
      key: string;
      row: ToolCallRow;
      subagentRow: SubagentRow;
    }
  | {
      kind: "externalChildList";
      key: string;
      rowId: number;
      rows: ToolCallRow[];
    };

export type AssistantSummaryToolCategory = "explore" | "run" | "change" | "session" | null;

export interface AssistantWorkSummaryGroup {
  key: string;
  items: ConversationAssistantWorkRenderItem[];
  isSummaryGroup: boolean;
  firstRowId: number;
  lastRowId: number;
  hasActiveItem: boolean;
}

export interface ConsecutiveSummaryGroupWorkItem {
  kind: "consecutiveSummaryGroup";
  key: string;
  rowId: number;
  lastRowId: number;
  items: ConversationAssistantWorkRenderItem[];
  hasActiveItem: boolean;
}

export type ConversationAssistantWorkGroupedItem =
  | ConversationAssistantWorkRenderItem
  | ConsecutiveSummaryGroupWorkItem;

// Tool call rows are immutable protocol objects; cache derived classification per object
// identity so streaming tail frames do not re-adapt historical rows.
const summaryCategoryByRow = new WeakMap<ToolCallRow, AssistantSummaryToolCategory>();

function isPolicyDeniedToolCallRow(row: ToolCallRow): boolean {
  return (
    row.status === "error" &&
    (row.error?.code === "denied" ||
      row.reviewerDenial !== undefined ||
      row.userDenied !== undefined)
  );
}

function resolveAssistantSummaryToolCategory(row: ToolCallRow): AssistantSummaryToolCategory {
  if (
    isPolicyDeniedToolCallRow(row) ||
    isExternalChildToolRow(row) ||
    isOrchestrationToolName(row.toolName)
  ) {
    return null;
  }
  const tool = toolCallRowToLegacyNode(row).toolCall;
  // Check dedicated workflow renderers by name before family fallback so snake_case workflow
  // calls (for example list_workflow_runs) are not misclassified into generic list/search.
  if (Object.values(workflowToolNames).some((matches) => matches(tool))) {
    return null;
  }
  const family = resolveToolCallIdentity(tool).family;
  if (family === "session-context") {
    return "session";
  }
  if (
    family === "file-read" ||
    family === "search" ||
    family === "explore" ||
    resolveWebToolKind(row.toolName) !== null
  ) {
    return "explore";
  }
  if (family === "shell" || family === "node-repl") {
    return "run";
  }
  if (family === "file-write") {
    return "change";
  }
  return null;
}

/** Cached tool-row summary category; immutable rows compute once and release via WeakMap. */
export function getAssistantSummaryToolCategory(
  row: AssistantWorkRow,
): AssistantSummaryToolCategory {
  if (row.kind !== "toolCall" || row.status === "pendingApproval") return null;
  const cached = summaryCategoryByRow.get(row);
  if (cached !== undefined) return cached;
  const category = resolveAssistantSummaryToolCategory(row);
  summaryCategoryByRow.set(row, category);
  return category;
}

export function extractSummaryItemToolRows(
  item: ConversationAssistantWorkRenderItem,
): readonly ToolCallRow[] {
  if (item.kind === "row") {
    return item.row.kind === "toolCall" ? [item.row] : [];
  }
  if (
    item.kind === "exploreGroup" ||
    item.kind === "executeGroup" ||
    item.kind === "changesGroup"
  ) {
    return item.rows;
  }
  return [];
}

export function getAssistantSummaryItemFirstRowId(
  item: ConversationAssistantWorkRenderItem,
): number {
  if (item.kind === "row" || item.kind === "agentToolCall") {
    return item.row.rowId;
  }
  return item.rows[0]?.rowId ?? item.rowId;
}

export function getAssistantSummaryItemLastRowId(
  item: ConversationAssistantWorkRenderItem,
): number {
  if (item.kind === "row" || item.kind === "agentToolCall") {
    return item.row.rowId;
  }
  return item.rows.at(-1)?.rowId ?? item.rowId;
}

export function isSummaryEligibleWorkItem(item: ConversationAssistantWorkRenderItem): boolean {
  if (item.kind === "row") {
    return item.row.kind === "reasoning" || getAssistantSummaryToolCategory(item.row) !== null;
  }
  if (
    item.kind === "exploreGroup" ||
    item.kind === "executeGroup" ||
    item.kind === "changesGroup"
  ) {
    return (
      item.rows.length > 0 && item.rows.every((row) => getAssistantSummaryToolCategory(row) !== null)
    );
  }
  return false;
}

export function isAssistantSummaryItemActive(item: ConversationAssistantWorkRenderItem): boolean {
  if (item.kind === "row") {
    const { row } = item;
    if (row.kind === "reasoning") return row.state === "streaming";
    return (
      row.kind === "toolCall" && (row.status === "inputStreaming" || row.status === "running")
    );
  }
  if (
    item.kind === "exploreGroup" ||
    item.kind === "executeGroup" ||
    item.kind === "changesGroup"
  ) {
    return item.rows.some((row) => row.status === "inputStreaming" || row.status === "running");
  }
  return false;
}

/**
 * Groups consecutive summary-eligible items (reasoning + explore/run/change/session tools and
 * their tool groups). Assistant text, workflow/orchestration/CUA/subagent cards, pending approvals,
 * and policy-denied calls act as hard boundaries and never fold.
 */
export function groupConsecutiveAssistantSummaries(
  items: readonly ConversationAssistantWorkRenderItem[],
): AssistantWorkSummaryGroup[] {
  const groups: AssistantWorkSummaryGroup[] = [];
  let current: AssistantWorkSummaryGroup | undefined;

  for (const item of items) {
    const firstRowId = getAssistantSummaryItemFirstRowId(item);
    const lastRowId = getAssistantSummaryItemLastRowId(item);
    if (!isSummaryEligibleWorkItem(item)) {
      groups.push({
        key: item.key,
        items: [item],
        isSummaryGroup: false,
        firstRowId,
        lastRowId,
        hasActiveItem: false,
      });
      current = undefined;
      continue;
    }

    const active = isAssistantSummaryItemActive(item);
    if (!current) {
      current = {
        key: item.key,
        items: [item],
        isSummaryGroup: false,
        firstRowId,
        lastRowId,
        hasActiveItem: active,
      };
      groups.push(current);
      continue;
    }

    current.items.push(item);
    current.isSummaryGroup = true;
    current.lastRowId = lastRowId;
    if (active) {
      current.hasActiveItem = true;
    }
  }

  return groups;
}

/** Folds runs of 2+ consecutive summary-eligible items into `consecutiveSummaryGroup` work items. */
export function foldConsecutiveSummaryGroups(
  items: readonly ConversationAssistantWorkRenderItem[],
): ConversationAssistantWorkGroupedItem[] {
  return groupConsecutiveAssistantSummaries(items).map((group) =>
    group.isSummaryGroup
      ? {
          kind: "consecutiveSummaryGroup" as const,
          key: `summary-group:${group.key}`,
          rowId: group.firstRowId,
          lastRowId: group.lastRowId,
          items: group.items,
          hasActiveItem: group.hasActiveItem,
        }
      : group.items[0]!,
  );
}

/** Returns the latest active streaming/running item in a summary group, if any. */
export function getActiveAssistantSummaryItem(
  items: readonly ConversationAssistantWorkRenderItem[],
): ConversationAssistantWorkRenderItem | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (isAssistantSummaryItemActive(item)) {
      return item;
    }
  }
  return undefined;
}
