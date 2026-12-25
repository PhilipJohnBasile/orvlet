/**
 * Width-driven workspace sidebar collapse. The shell collapses the sidebar when the conversation
 * gets too narrow after a window resize and remembers that the collapse was automatic. Only an
 * automatic collapse is undone when the window becomes wide enough again; a sidebar the user
 * collapsed (or re-opened) is never changed by resizing.
 */
export type SidebarAutoCollapseAction = "collapse" | "expand" | "none";

/** Extra room required before re-expanding, so a window near the threshold does not flap. */
export const SIDEBAR_AUTO_EXPAND_HYSTERESIS_PX = 48;

export function resolveSidebarAutoCollapseAction({
  conversationWidthPx,
  isSidebarVisible,
  sidebarAutoCollapsed,
  sidebarWidthPx,
  collapsedSidebarWidthPx,
  thresholdPx,
  hysteresisPx = SIDEBAR_AUTO_EXPAND_HYSTERESIS_PX,
}: {
  conversationWidthPx: number;
  isSidebarVisible: boolean;
  /** True only while the current collapse was made by this rule, not by the user. */
  sidebarAutoCollapsed: boolean;
  /** Expanded sidebar width. */
  sidebarWidthPx: number;
  /** Width the collapsed sidebar still occupies (desktop inset), usually 0-4px. */
  collapsedSidebarWidthPx: number;
  thresholdPx: number;
  hysteresisPx?: number;
}): SidebarAutoCollapseAction {
  if (!Number.isFinite(conversationWidthPx)) {
    return "none";
  }
  if (isSidebarVisible) {
    return conversationWidthPx < thresholdPx ? "collapse" : "none";
  }
  if (!sidebarAutoCollapsed) {
    return "none";
  }
  const widthAfterExpandPx =
    conversationWidthPx - Math.max(0, sidebarWidthPx - collapsedSidebarWidthPx);
  return widthAfterExpandPx >= thresholdPx + hysteresisPx ? "expand" : "none";
}
