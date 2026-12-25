// The virtual scrolling core: v4 timeline bottom-following state machine (pure function, no DOM/React dependency).
//
// The terminology (scrollAnchor):
// - The user is at the bottom → following=true; new content / stream delta / automatic bottom scrolling;
// - The user scrolls down → following=false: the flow's growth cannot pull the view back to the reading position, so the "back to bottom" button appears;
// - The user manually scrolls back to the bottom (or clicks the button) → return to following.
//
// following reflects the user's scroll intent, not instantaneous geometry: only real user scroll input can change it;
// Programmatic, terminal-compression, and virtualizer-height-compensation scroll events only update the geometry state.
//

/** Distance from the bottom: less than this is considered "at the bottom"; the value covers subpixel scrolling along with the last row's padding. */
const BOTTOM_ANCHOR_EPSILON_PX = 48;

interface TimelineScrollMetrics {
  /** The scroll container's scrollTop. */
  scrollTop: number;
  /** Visible height of the scroll container (clientHeight). */
  viewportHeight: number;
  /** Total content height (scrollHeight). */
  contentHeight: number;
}

/** Remaining scrollable distance to the bottom (0 if the content fits in one screen). */
export function distanceToBottom(metrics: TimelineScrollMetrics): number {
  return Math.max(0, metrics.contentHeight - metrics.viewportHeight - metrics.scrollTop);
}

export function isAtBottom(
  metrics: TimelineScrollMetrics,
  epsilonPx: number = BOTTOM_ANCHOR_EPSILON_PX,
): boolean {
  return distanceToBottom(metrics) <= epsilonPx;
}

/**
 * Post-scroll handler. Rule: at the bottom ⇔ following.
 * It covers three sources without needing to distinguish them: user scroll (leaving the bottom → stop following; returning to the bottom → resume),
 * and programmatic scroll (to the bottom → keep following).
 */
function nextFollowingAfterScroll(
  metrics: TimelineScrollMetrics,
  epsilonPx: number = BOTTOM_ANCHOR_EPSILON_PX,
): boolean {
  return isAtBottom(metrics, epsilonPx);
}

type TimelineScrollEventSource = "user" | "programmatic" | "layout";

/**
 * Post-scroll decision: programmatic scroll does not change the user's intent; only user input
 * and the final position decide whether to follow.
 */
export function resolveFollowingAfterScroll(input: {
  following: boolean;
  metrics: TimelineScrollMetrics;
  source: TimelineScrollEventSource;
  epsilonPx?: number;
}): boolean {
  if (input.source !== "user") return input.following;
  return nextFollowingAfterScroll(input.metrics, input.epsilonPx);
}

/**
 * After content changes (new line added / streaming delta / dynamic height correction):
 * if following → scroll to bottom; if not following → keep the reading position (do not pull back).
 */
export function anchorActionAfterContentChange(
  following: boolean,
  contentWidthChanging: boolean = false,
): "stickToBottom" | "hold" {
  return following && !contentWidthChanging ? "stickToBottom" : "hold";
}

/**
 * virtualizer scroll compensation decision after dynamic measurement.
 * Width resize changes the height of many messages at once; compensating scrollTop at that point would cause visible jitter.
 */
export function shouldAdjustVirtualizerForItemSizeChange(input: {
  following: boolean;
  suppressAdjustment: boolean;
  contentWidthChanging: boolean;
  itemEnd: number;
  scrollTop: number;
}): boolean {
  if (input.suppressAdjustment || input.following || input.contentWidthChanging) {
    return false;
  }
  return input.itemEnd <= input.scrollTop;
}

/** Unobserved rolling judgment disadvantage: less than that value scrollTop Returns are viewed as a subpixel trembling, not as a user roll. */
const UNOBSERVED_SCROLL_EPSILON_PX = 2;

export type TimelineUserScrollIntent = "none" | "awayFromBottom" | "towardBottom" | "unknown";

/** wheel of deltaY and scrollTop Synchronization: The negative value read the content earlier, the positive value is close to the bottom. */
export function timelineWheelScrollIntent(deltaY: number): TimelineUserScrollIntent {
  if (deltaY < 0) return "awayFromBottom";
  if (deltaY > 0) return "towardBottom";
  return "none";
}

/** touch Finger moves with scrollTop The reverse: The finger shift indicates the reading of the earlier content. */
export function timelineTouchScrollIntent(
  previousClientY: number,
  nextClientY: number,
): TimelineUserScrollIntent {
  if (nextClientY > previousClientY) return "awayFromBottom";
  if (nextClientY < previousClientY) return "towardBottom";
  return "none";
}

/** Keyboard rolling intention; the light mark in the input control is not included timeline to roll. */
export function timelineKeyboardScrollIntent(input: {
  key: string;
  shiftKey: boolean;
  editableTarget: boolean;
}): TimelineUserScrollIntent {
  if (input.editableTarget) return "none";
  if (input.key === "ArrowUp" || input.key === "PageUp" || input.key === "Home") {
    return "awayFromBottom";
  }
  if (input.key === "ArrowDown" || input.key === "PageDown" || input.key === "End") {
    return "towardBottom";
  }
  if (input.key === " ") {
    return input.shiftKey ? "awayFromBottom" : "towardBottom";
  }
  return "none";
}

/**
 * The user's scroll intent is captured before the content-change commit at the bottom.
 *
 * It is followed up by a scroll event, but the scroll event is dispatched after the rendering triggered by the scroll:
 * after the user (wheel/touch) writes scrollTop, before the event is dispatched, if a
 * React commit with changed totalSize/rowCount occurs (a flow delta, a ResizeObserver height fix,
 * or a window recomputation caused by a composer size change), the effect will **end with following=true**,
 * pulling scrollTop back to the bottom and making the bottom-return
 * scroll case follow the true judgement — user/test scrolls are all
 * overridden ("resize/measurement commit takes the right to scroll").
 *
 * The rules of accounting (run before the bottom action, feed real-time indicators for the commit):
 * 1. clearly scrolled up → drop following immediately; terminal/layout commits must also apply;
 * 2. no user input → keep following as well, since the scrollTop return caused by the virtualizer/overlap is not a scroll;
 * 3. unknown direction or user input → the downpoint goes back to following, the clear return is discarded, the rest is kept.
 */
export function reconcileFollowingForContentAnchor(input: {
  /** The current follow-up ( scroll The value of the event is driven). */
  following: boolean;
  /** commit The real-time rolling indicator of the moment (pre-setting motion). */
  metrics: TimelineScrollMetrics;
  /** The component was recently “accounted” scrollTop (scroll Event read value or programmed re-read value after writing). */
  lastObservedScrollTop: number;
  /** Current content commit Previously captured users roll the intention; when ignored by old unknown sources. */
  userScrollIntent?: TimelineUserScrollIntent;
  bottomEpsilonPx?: number;
  scrollEpsilonPx?: number;
}): boolean {
  const userScrollIntent = input.userScrollIntent ?? "unknown";
  if (userScrollIntent === "awayFromBottom") return false;
  if (userScrollIntent === "none") return input.following;
  if (isAtBottom(input.metrics, input.bottomEpsilonPx ?? BOTTOM_ANCHOR_EPSILON_PX)) {
    return true;
  }
  const unobservedUpscroll =
    input.metrics.scrollTop <
    input.lastObservedScrollTop - (input.scrollEpsilonPx ?? UNOBSERVED_SCROLL_EPSILON_PX);
  if (unobservedUpscroll) {
    return false;
  }
  return input.following;
}

/** "Back to the bottom button “Visibility”: Show only when the following is disabled and the content is actually present. */
export function shouldShowBackToBottom(following: boolean, rowCount: number): boolean {
  return !following && rowCount > 0;
}

/** Session Toggle / First attached: re-set to follow (open the session position to the latest news). */
export function initialFollowing(): boolean {
  return true;
}

// ── loadOlder: prepend Rolling Routes (Virtual Rolling Pre-Installed Classic Hole)──
//
// When the history line is pressed to the top of the window, the user is reading the line (link point) in the position in the viewing gate does not move.
// The virtual list below the front insert only changes the total height (both available) turn by turnId Cache measurements, without re-entry),
// Therefore, the restoration is determined = scrollTop The “First Input Content Supporting Part”:
//   scrollTop' = scrollTop + (nextTotalSize - prevTotalSize)
// Prerequisite: render unit key stability (getItemKey=turnId) and no
// other measurements in the same section — prepend commit: the new line
// only estimates the height, followed by ResizeObserver correction to go
// virtualizer
// The ordinary shift Logic, no longer through this function.

export interface PrependVirtualAnchor {
  key: string;
  /** The Point measurement The starting point is relative to the top of the view. */
  offsetTop: number;
  start: number;
}

/**
 * The same stability key in prepend Then it is necessary to apply scrollTop The amendment.
 *
 * to provoke loadOlder to rows between submission, restore layout or virtualizer Maybe I write again
 * scrollTop; Only overloaded measurement.start The difference will repeat this intermediate transfer. to trigger the moment
 * Save the viewover to calculate the absolute goal and reduce the real time scrollTop, It is possible to restore the original reading position.
 */
export function prependVirtualAnchorAdjustment(
  previous: PrependVirtualAnchor,
  next: PrependVirtualAnchor,
  currentScrollTop: number,
): number | null {
  if (previous.key !== next.key) return null;
  if (
    !Number.isFinite(previous.offsetTop) ||
    !Number.isFinite(next.start) ||
    !Number.isFinite(currentScrollTop)
  ) {
    return null;
  }
  return next.start - previous.offsetTop - currentScrollTop;
}

interface PrependAnchorInput {
  /** The previous one commit The window first rowId (null = It is not possible). */
  prevFirstRowId: number | null;
  /** this commit The window first rowId (null = to be empty). */
  nextFirstRowId: number | null;
  /** The previous one commit The virtual list is at the total height. */
  prevTotalSize: number;
  /** this commit The virtual list is at the total height. */
  nextTotalSize: number;
}

/**
 * The previous post scrollTop Zoom. First row only rowId When it is small, it returns
 * Added/replaced/clear/First of all null (Do not move the scrolling position to the bottom anchored logic).
 */
export function prependScrollAdjustment(input: PrependAnchorInput): number | null {
  if (input.prevFirstRowId === null || input.nextFirstRowId === null) {
    return null;
  }
  if (input.nextFirstRowId >= input.prevFirstRowId) return null;
  const delta = input.nextTotalSize - input.prevTotalSize;
  return delta > 0 ? delta : null;
}

/** Top trigger threshold: a distance from the top smaller than this is treated as "at the top" and pulls the window earlier automatically. */
const LOAD_OLDER_TRIGGER_PX = 64;

/** Two front-end pages, network and rendering should be completed before the user reaches the window boundaries. */
const LOAD_OLDER_PREFETCH_VIEWPORTS = 2;

export function historyPrefetchTriggerPx(viewportHeight: number): number {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return LOAD_OLDER_TRIGGER_PX;
  }
  return Math.max(LOAD_OLDER_TRIGGER_PX, viewportHeight * LOAD_OLDER_PREFETCH_VIEWPORTS);
}

/** scroll Should the incident be triggered? loadOlder (to the top + The Cora + Not on the way). */
export function shouldTriggerLoadOlder(input: {
  scrollTop: number;
  canLoadOlder: boolean;
  loadingOlder: boolean;
  triggerPx?: number;
}): boolean {
  return (
    input.canLoadOlder &&
    !input.loadingOlder &&
    input.scrollTop <= (input.triggerPx ?? LOAD_OLDER_TRIGGER_PX)
  );
}

export { preserveReadingPosition } from "./preserveReadingPosition.js";
