// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export interface SeenAcknowledgementInput {
  /** The task's chat is the focused, visible tab. */
  chatFocusedAndVisible: boolean;
  /** The finished turn's result row has rendered in the transcript. */
  resultRowRendered: boolean;
  /** The transcript is scrolled to the latest edge. */
  atLatestEdge: boolean;
  /** The OS window has focus. */
  windowFocused: boolean;
}

/** All four conditions must hold before a finished task's unread mark may clear. */
export function isResultSeen(input: SeenAcknowledgementInput): boolean {
  return (
    input.chatFocusedAndVisible &&
    input.resultRowRendered &&
    input.atLatestEdge &&
    input.windowFocused
  );
}

export interface UnreadMark {
  unreadAt: number;
  /** Set when the user marked it unread by hand: it survives the current visit. */
  handMarked: boolean;
  /** True once the task has been left since the hand mark. */
  visitEndedSinceMark: boolean;
}

/**
 * Decide the next unread mark. A hand-marked unread stays lit until the next visit (the visit that was open
 * when it was marked does not clear it); an automatic mark clears as soon as the result is seen.
 */
export function nextUnreadMark(
  mark: UnreadMark | null,
  input: SeenAcknowledgementInput,
): UnreadMark | null {
  if (!mark) return null;
  if (!isResultSeen(input)) return mark;
  if (mark.handMarked && !mark.visitEndedSinceMark) return mark;
  return null;
}

/** True when the renderer window has OS focus; environments without a document count as focused. */
export function isWindowFocusedForSeen(): boolean {
  if (typeof document === "undefined" || typeof document.hasFocus !== "function") return true;
  return document.hasFocus();
}
