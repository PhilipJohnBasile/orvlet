// Pure menu-bar and Dock status state derivation (Wave 11D #18).

export type DesktopTrayStatusState = "idle" | "running" | "unread";

export interface DesktopTrayStatusCounts {
  runningCount: number;
  waitingCount: number;
  unreadCount: number;
}

/**
 * Derives the three native tray icon states (`running` takes precedence over `unread`,
 * which takes precedence over `idle`). Waiting-for-input tasks surface under `unread`
 * so the user notices attention is required even if no agent is actively streaming.
 */
export function resolveTrayStatusState(counts: DesktopTrayStatusCounts): DesktopTrayStatusState {
  if (counts.runningCount > 0) return "running";
  if (counts.waitingCount > 0 || counts.unreadCount > 0) return "unread";
  return "idle";
}

export function formatTrayTooltip(
  baseTooltip: string,
  state: DesktopTrayStatusState,
  counts: DesktopTrayStatusCounts,
  residentModelName?: string,
): string {
  const parts: string[] = [];
  if (state !== "idle") {
    if (counts.waitingCount > 0) parts.push(`${counts.waitingCount} waiting`);
    if (counts.runningCount > 0) parts.push(`${counts.runningCount} running`);
    if (counts.unreadCount > 0) parts.push(`${counts.unreadCount} unread`);
  }
  const localModel = residentModelName?.trim();
  if (localModel) parts.push(`Local: ${localModel}`);
  return parts.length > 0 ? `${baseTooltip} — ${parts.join(", ")}` : baseTooltip;
}

/**
 * Compact Dock badge string for macOS `app.dock.setBadge`: numeric count for unread,
 * "!" for waiting-for-user without unread, "•" when running quietly, or "" when idle.
 */
export function resolveDockBadgeLabel(counts: DesktopTrayStatusCounts): string {
  if (counts.unreadCount > 0) return String(counts.unreadCount);
  if (counts.waitingCount > 0) return "!";
  if (counts.runningCount > 0) return "•";
  return "";
}
