import type { ConversationTurnNavigatorItem } from "@/v4/conversationTurnNavigatorHelpers.js";

export interface ConversationMinimapEntry {
  key: string;
  turnNumber: number;
  index: number;
  unitIndex: number;
  rowId: number;
  label: string;
  active: boolean;
  isRunning: boolean;
}

const MAX_MINIMAP_LABEL_CHARS = 52;

export function formatMinimapTurnLabel(rawPreview: string, turnNumber: number): string {
  const singleLine = rawPreview.replace(/\s+/g, " ").trim();
  if (!singleLine) return `Turn ${turnNumber}`;
  if (singleLine.length <= MAX_MINIMAP_LABEL_CHARS) return singleLine;
  return `${singleLine.slice(0, MAX_MINIMAP_LABEL_CHARS - 1).trimEnd()}…`;
}

export function buildConversationMinimapEntries(
  items: readonly ConversationTurnNavigatorItem[],
  activeItemIndex: number,
): ConversationMinimapEntry[] {
  return items.map((item, index) => ({
    key: item.key,
    turnNumber: index + 1,
    index,
    unitIndex: item.unitIndex,
    rowId: item.rowId,
    label: formatMinimapTurnLabel(item.userPreview, index + 1),
    active: index === activeItemIndex,
    isRunning: item.isRunning,
  }));
}
