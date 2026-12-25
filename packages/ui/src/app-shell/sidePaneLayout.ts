export const SIDE_PANE_DEFAULT_EXPANDED_SIZE = "45%";
export const SIDE_PANE_DEFAULT_EXPANDED_RATIO = 0.45;
/** The pane's own minimum (matches the resizable panel's minSize). */
export const SIDE_PANE_MIN_WIDTH_PX = 240;
/** A first-opened pane is at least this wide when the body allows it. */
const SIDE_PANE_DEFAULT_MIN_WIDTH_PX = 320;
/** The conversation keeps about this much room when the pane first opens, when it can. */
const SIDE_PANE_DEFAULT_CONVERSATION_ROOM_PX = 600;
const SIDE_PANE_MAX_RATIO = 0.65;

/**
 * The width a side pane opens at before the user has resized it: 45% of the workspace body,
 * reduced so the conversation keeps about 600 px, but not below 320 px (and never below the
 * pane's 240 px minimum). Returns null when the body width is unknown.
 */
export function resolveSidePaneDefaultExpandedWidthPx(bodyWidthPx: number): number | null {
  if (!Number.isFinite(bodyWidthPx) || bodyWidthPx <= 0) return null;
  const preferred = bodyWidthPx * SIDE_PANE_DEFAULT_EXPANDED_RATIO;
  const leavingConversationRoom = Math.max(
    SIDE_PANE_DEFAULT_MIN_WIDTH_PX,
    bodyWidthPx - SIDE_PANE_DEFAULT_CONVERSATION_ROOM_PX,
  );
  const width = Math.min(preferred, leavingConversationRoom, bodyWidthPx * SIDE_PANE_MAX_RATIO);
  return Math.round(Math.max(SIDE_PANE_MIN_WIDTH_PX, width));
}

export type SidePaneAutoCollapseAction =
  | "collapse-sidebar"
  | "collapse-side-pane"
  | "reopen-side-pane"
  | "none";

/** Extra room required before re-opening an automatically closed pane, so it does not flap. */
export const SIDE_PANE_AUTO_REOPEN_HYSTERESIS_PX = 48;

/**
 * Width-driven side pane rule, run after a window resize settles. When the conversation gets
 * narrower than the threshold while the pane is open, the sidebar yields first when hiding it gives
 * the conversation enough room (both panels share the freed width by their current ratio);
 * otherwise the pane closes. Only a pane this rule closed is re-opened, once the conversation would
 * keep the threshold plus the hysteresis beside the pane at the share it had when it closed. A pane
 * the user closed or opened is never changed by resizing.
 */
export function resolveSidePaneAutoCollapseAction({
  conversationWidthPx,
  sidePaneWidthPx,
  isSidePaneOpen,
  sidePaneAutoCollapsed,
  collapsedSidePaneRatio,
  isSidebarVisible,
  sidebarFreedWidthPx,
  thresholdPx,
  hysteresisPx = SIDE_PANE_AUTO_REOPEN_HYSTERESIS_PX,
}: {
  conversationWidthPx: number;
  /** Current pane width; 0 while closed. */
  sidePaneWidthPx: number;
  isSidePaneOpen: boolean;
  /** True only while the pane is closed because this rule closed it. */
  sidePaneAutoCollapsed: boolean;
  /** The pane's share of the body when this rule closed it. */
  collapsedSidePaneRatio: number;
  isSidebarVisible: boolean;
  /** Width the body gains when the sidebar hides. */
  sidebarFreedWidthPx: number;
  thresholdPx: number;
  hysteresisPx?: number;
}): SidePaneAutoCollapseAction {
  if (!Number.isFinite(conversationWidthPx)) return "none";
  if (isSidePaneOpen) {
    if (conversationWidthPx >= thresholdPx) return "none";
    const bodyWidthPx = conversationWidthPx + Math.max(0, sidePaneWidthPx);
    if (isSidebarVisible && sidebarFreedWidthPx > 0 && bodyWidthPx > 0) {
      const conversationShare = conversationWidthPx / bodyWidthPx;
      if (conversationShare * (bodyWidthPx + sidebarFreedWidthPx) >= thresholdPx) {
        return "collapse-sidebar";
      }
    }
    return "collapse-side-pane";
  }
  if (!sidePaneAutoCollapsed) return "none";
  const ratio = Number.isFinite(collapsedSidePaneRatio)
    ? Math.min(SIDE_PANE_MAX_RATIO, Math.max(0, collapsedSidePaneRatio))
    : SIDE_PANE_DEFAULT_EXPANDED_RATIO;
  return conversationWidthPx * (1 - ratio) >= thresholdPx + hysteresisPx
    ? "reopen-side-pane"
    : "none";
}

const SIDE_PANE_TAB_MIN_WIDTH_PX = 60;
const SIDE_PANE_TAB_GAP_PX = 4;
const SIDE_PANE_TAB_OVERFLOW_TOLERANCE_PX = 1;

export function resolveSidePaneTabsOverflow({
  addButtonInside,
  addButtonWidth,
  tabCount,
  viewportWidth,
}: {
  addButtonInside: boolean;
  addButtonWidth: number;
  tabCount: number;
  viewportWidth: number;
}): boolean {
  const tabsWidth =
    tabCount * SIDE_PANE_TAB_MIN_WIDTH_PX + Math.max(0, tabCount - 1) * SIDE_PANE_TAB_GAP_PX;
  const addButtonGap = tabCount > 0 ? SIDE_PANE_TAB_GAP_PX : 0;
  const viewportWidthWithAddButtonInside = viewportWidth + (addButtonInside ? 0 : addButtonWidth);
  const contentWidthWithAddButtonInside = tabsWidth + addButtonGap + addButtonWidth;

  return (
    contentWidthWithAddButtonInside >
    viewportWidthWithAddButtonInside + SIDE_PANE_TAB_OVERFLOW_TOLERANCE_PX
  );
}
