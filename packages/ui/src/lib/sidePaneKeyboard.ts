// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Keyboard group cycling, tab reorder and unavailable reasons for the side pane
// (specs/side-pane-layout.md, "Keyboard arrangement"). Pure rules over the groups in visual order.

export const SIDE_PANE_MAX_GROUPS = 4;

export interface KeyboardLikeEvent {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
}

export type SidePaneKeyboardAction =
  | { kind: "cycle-group"; delta: 1 | -1 }
  | { kind: "reorder-tab"; delta: 1 | -1 };

/**
 * Ctrl+F6 / Ctrl+Shift+F6 move focus to the next / previous group; Alt+Shift+ArrowLeft/Right
 * move the focused tab one place. Anything else (including other modifiers) is not ours.
 */
export function sidePaneKeyboardAction(event: KeyboardLikeEvent): SidePaneKeyboardAction | null {
  if (event.isComposing || event.metaKey) return null;
  if (event.key === "F6" && event.ctrlKey && !event.altKey) {
    return { kind: "cycle-group", delta: event.shiftKey ? -1 : 1 };
  }
  if (event.altKey && event.shiftKey && !event.ctrlKey) {
    if (event.key === "ArrowLeft") return { kind: "reorder-tab", delta: -1 };
    if (event.key === "ArrowRight") return { kind: "reorder-tab", delta: 1 };
  }
  return null;
}

/** The group after (delta 1) or before (-1) `current` in visual order, wrapping; null with one group. */
export function cycleGroupRegion<R extends string>(
  regionsInVisualOrder: readonly R[],
  current: R | null | undefined,
  delta: 1 | -1,
): R | null {
  if (regionsInVisualOrder.length < 2) return null;
  const index = current ? regionsInVisualOrder.indexOf(current) : -1;
  const from = index < 0 ? (delta === 1 ? -1 : 0) : index;
  return regionsInVisualOrder[(from + delta + regionsInVisualOrder.length) % regionsInVisualOrder.length] ?? null;
}

/** The tab id `delta` places from `tabId` in its group, or why it cannot move. */
export function reorderTarget(
  tabIdsInGroup: readonly string[],
  tabId: string,
  delta: 1 | -1,
): { overId: string } | { reason: string } {
  const index = tabIdsInGroup.indexOf(tabId);
  if (index < 0) return { reason: "This tab is not in the group." };
  if (tabIdsInGroup.length < 2) return { reason: "This group has only one tab." };
  const over = tabIdsInGroup[index + delta];
  if (over === undefined) {
    return { reason: delta === -1 ? "This is the first tab." : "This is the last tab." };
  }
  return { overId: over };
}

export type ArrangementCommand = "split" | "closeOthers" | "closeToRight" | "move" | "closeGroup";

/** Why an arrangement command is unavailable, or null when it is available. */
export function arrangementUnavailableReason(
  command: ArrangementCommand,
  context: { groupCount: number; tabCount?: number; tabIndex?: number },
): string | null {
  switch (command) {
    case "split":
      return context.groupCount >= SIDE_PANE_MAX_GROUPS ? "Maximum of four groups" : null;
    case "closeOthers":
      return (context.tabCount ?? 0) > 1 ? null : "This is the only tab.";
    case "closeToRight":
      return (context.tabIndex ?? 0) < (context.tabCount ?? 0) - 1 ? null : "There are no tabs to the right.";
    case "move":
      return (context.tabCount ?? 0) > 1 || context.groupCount > 1 ? null : "Open another tab before moving this one to a new group.";
    case "closeGroup":
      return context.groupCount > 1 ? null : "There is only one group.";
  }
}
