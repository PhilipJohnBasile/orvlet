import { resolveDockBadgeLabel, type DesktopTrayStatusCounts } from "./trayStatusState.js";

type AppBadgeSetter = (count: number) => void;

export function parseWindowUnreadCount(payload: unknown): number | null {
  if (typeof payload !== "number" || !Number.isInteger(payload) || payload < 0) {
    return null;
  }

  return payload;
}

export function sumWindowUnreadCounts(windowUnreadCountMap: ReadonlyMap<number, number>): number {
  let totalUnreadCount = 0;

  for (const unreadCount of windowUnreadCountMap.values()) {
    totalUnreadCount += unreadCount;
  }

  return totalUnreadCount;
}

/** macOS Dock badge support (Apple Silicon macOS desktop only). */
function supportsAppUnreadBadge(platform: NodeJS.Platform): boolean {
  return platform === "darwin";
}

export function syncAppUnreadBadge(options: {
  platform: NodeJS.Platform;
  totalUnreadCount: number;
  setBadgeCount: AppBadgeSetter;
}): void {
  if (!supportsAppUnreadBadge(options.platform)) {
    return;
  }

  options.setBadgeCount(options.totalUnreadCount);
}

export function syncAppDockStatusBadge(options: {
  platform: NodeJS.Platform;
  counts: DesktopTrayStatusCounts;
  setDockBadge: (label: string) => void;
}): void {
  if (options.platform !== "darwin") return;
  options.setDockBadge(resolveDockBadgeLabel(options.counts));
}
