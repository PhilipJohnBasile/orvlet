// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pane menus named by contents (specs/side-pane-layout.md, "Menu naming"): destination panes are
// described by their tab names, not ids.

export const PANE_LABEL_MAX_NAMES = 3;

/** "Changes, Review" for up to three names, "A, B, C +2" beyond, "empty" when there are none. */
export function paneContentsSummary(names: readonly string[], max: number = PANE_LABEL_MAX_NAMES): string {
  const clean = names.map((name) => name.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (clean.length === 0) return "empty";
  if (clean.length <= max) return clean.join(", ");
  return `${clean.slice(0, max).join(", ")} +${clean.length - max}`;
}

/** "Move to right pane (Changes, Review)" or "Move to right pane (empty)". */
export function paneMenuLabel(base: string, names: readonly string[]): string {
  return `${base} (${paneContentsSummary(names)})`;
}

/**
 * Conversation split panes: moving or opening a chat to the right always makes a new pane beside the
 * focused one (`splitPaneAtSide`), so the destination holds nothing yet.
 */
export const MOVE_TO_RIGHT_PANE_LABEL = paneMenuLabel("Move to right pane", []);
export const OPEN_IN_RIGHT_PANE_LABEL = paneMenuLabel("Open in right pane", []);

/**
 * The join target of "Close group": the closed group's tabs go to the next group, or the previous one
 * for the last group (`mergeSidePaneRegion`). Named by position and contents, never by id.
 */
export function joinGroupTitle(groupTitles: ReadonlyArray<readonly string[]>, index: number): string | undefined {
  if (groupTitles.length < 2 || index < 0 || index >= groupTitles.length) return undefined;
  const targetIndex = index + 1 < groupTitles.length ? index + 1 : index - 1;
  return paneMenuLabel(`Close group and keep its tabs in group ${targetIndex + 1}`, groupTitles[targetIndex]!);
}
