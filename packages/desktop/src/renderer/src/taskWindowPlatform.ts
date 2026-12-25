import type { IPlatformService } from "@orvlet/shared";

const noop = () => {};
const noopSubscription = () => noop;

/**
 * Task window (specs/desktop-windows.md, section 2): the renderer shares its owner window's Local
 * Host, and the owner window already reports window-level state for that Host. A task window
 * therefore does not report renderer readiness (folders and links go to main windows), window
 * tabs, unread counts, the active task, temporary chat counts, the task menu summary, the Split
 * View menu state, the Quick Entry target or task notifications, and it takes no Quick Entry text.
 */
export function createTaskWindowPlatform(base: IPlatformService): IPlatformService {
  return {
    ...base,
    notifyRendererReady: noop,
    showTaskNotification: noop,
    syncWindowTabs: noop,
    syncWindowUnreadCount: noop,
    syncActiveTaskSession: noop,
    setTemporaryChatCount: noop,
    setTemporaryChatSessions: noop,
    syncWindowTaskMenuSummary: noop,
    syncSplitViewMenuState: noop,
    syncQuickEntryTarget: noop,
    takeQuickEntries: () => Promise.resolve([]),
    onQuickEntryAvailable: noopSubscription,
    onOpenWorkspacePath: noopSubscription,
    onTaskNotificationClick: noopSubscription,
    onTaskNotificationAction: noopSubscription,
  };
}
