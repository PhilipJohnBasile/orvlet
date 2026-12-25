import {
  closeSidePaneTab,
  getVisibleSidePaneTabs,
  type WorkspaceSidePaneState,
  type WorkspaceSidePaneTab,
} from "./workspaceSidePane.js";

export interface RecentClosedSidePaneTab {
  tab: WorkspaceSidePaneTab;
  workspaceKey: string;
  closedAt: number;
}

export interface ClosedSidePaneScope {
  workspaceKey: string;
  ownerTaskId: string | null;
  isOfficeMode: boolean;
}

/** The window owns one bounded list; a descriptor never inherits a later workspace. */
export function rememberClosedSidePaneTabs(
  current: readonly RecentClosedSidePaneTab[],
  tabs: readonly WorkspaceSidePaneTab[],
  workspaceKey: string,
  browserUrls: Readonly<Record<string, string>>,
  closedAt: number,
): RecentClosedSidePaneTab[] {
  const entries = tabs
    .filter((tab) => tab.type !== "selection-side-chat" && tab.type !== "browser-use")
    .map((tab) => ({
      workspaceKey,
      closedAt,
      tab:
        tab.type === "browser"
          ? { ...tab, initialUrl: browserUrls[tab.id] ?? tab.initialUrl }
          : tab,
    }));
  const closingIds = new Set(entries.map(({ tab }) => tab.id));
  return [
    ...entries,
    ...current.filter((item) => item.workspaceKey !== workspaceKey || !closingIds.has(item.tab.id)),
  ].slice(0, 8);
}

export function canReopenSidePaneTab(
  item: RecentClosedSidePaneTab,
  scope: ClosedSidePaneScope,
): boolean {
  return (
    item.workspaceKey === scope.workspaceKey &&
    getVisibleSidePaneTabs([item.tab], scope).length > 0 &&
    (!scope.isOfficeMode || (item.tab.type !== "terminal" && item.tab.type !== "git"))
  );
}

export function prepareReopenedSidePaneTab(
  item: RecentClosedSidePaneTab,
  scope: ClosedSidePaneScope,
  freshBrowserId: () => string,
): WorkspaceSidePaneTab | null {
  if (!canReopenSidePaneTab(item, scope)) return null;
  if (item.tab.type !== "browser") return item.tab;
  const { residency: _residency, residencyGeneration: _generation, ...tab } = item.tab;
  return { ...tab, id: freshBrowserId() };
}

/** Close the admitted IDs only; a tab added during Main's acknowledgement is not in this set. */
export function removeClosedSidePaneTabs(
  current: WorkspaceSidePaneState | null,
  tabs: readonly WorkspaceSidePaneTab[],
): WorkspaceSidePaneState | null {
  return tabs.reduce((state, tab) => {
    const candidate = state?.tabs.find((item) => item.id === tab.id);
    return candidate && isAdmittedSidePaneTabCurrent(tab, candidate)
      ? closeSidePaneTab(state, tab.id)
      : state;
  }, current);
}

/** Ordinary descriptors must still be the admitted object. Browser metadata may change while
 * Main closes its guest; the browser ID is a fresh UUID on every creation and reopen. */
export function isAdmittedSidePaneTabCurrent(
  admitted: WorkspaceSidePaneTab,
  current: WorkspaceSidePaneTab | undefined,
): boolean {
  if (admitted === current) return true;
  if (admitted.type !== "browser" && admitted.type !== "browser-use") return false;
  return (
    !current ||
    (current.type === admitted.type &&
      current.id === admitted.id &&
      current.openedAt === admitted.openedAt &&
      current.workspaceKey === admitted.workspaceKey &&
      current.ownerTaskId === admitted.ownerTaskId)
  );
}
