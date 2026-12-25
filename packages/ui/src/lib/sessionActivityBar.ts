import type { WorkspaceSidePaneTab } from "./workspaceSidePane.js";

export type ActivityBarGroupId = "changes" | "files" | "browser" | "canvases";

export interface ActivityBarGroup {
  id: ActivityBarGroupId;
  label: string;
  shortcutDigit: 1 | 2 | 3 | 4;
  tabTypes: readonly string[];
}

export const ACTIVITY_BAR_GROUPS: readonly ActivityBarGroup[] = [
  { id: "changes", label: "Changes", shortcutDigit: 1, tabTypes: ["git"] },
  { id: "files", label: "Files", shortcutDigit: 2, tabTypes: ["code-viewer", "find-in-files", "specs"] },
  { id: "browser", label: "Browser", shortcutDigit: 3, tabTypes: ["browser", "browser-use"] },
  { id: "canvases", label: "Canvases", shortcutDigit: 4, tabTypes: ["whiteboard", "artifact", "treemapping", "notes"] },
];

export interface ActivityBarItem {
  id: ActivityBarGroupId;
  label: string;
  count: number;
  disabled: boolean;
  active: boolean;
  /** Tab to activate when the item is chosen: the group's most recently opened tab. */
  targetTabId: string | undefined;
}

type TabLike = Pick<WorkspaceSidePaneTab, "id" | "type" | "openedAt">;

export function buildActivityBar(tabs: readonly TabLike[], activeTabId: string | undefined): ActivityBarItem[] {
  return ACTIVITY_BAR_GROUPS.map((group) => {
    const members = tabs.filter((tab) => group.tabTypes.includes(tab.type));
    const latest = members.reduce<TabLike | undefined>((best, tab) => (best === undefined || (tab.openedAt ?? 0) >= (best.openedAt ?? 0) ? tab : best), undefined);
    return {
      id: group.id,
      label: group.label,
      count: members.length,
      disabled: members.length === 0,
      active: members.some((tab) => tab.id === activeTabId),
      targetTabId: latest?.id,
    };
  });
}

/** Ctrl+Alt+1..4 (Cmd+Alt+1..4 on macOS) → the group to select, or undefined. */
export function activityBarGroupForShortcut(event: { key: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean }, isMac: boolean): ActivityBarGroupId | undefined {
  if (!event.altKey || (isMac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey)) return undefined;
  return ACTIVITY_BAR_GROUPS.find((group) => String(group.shortcutDigit) === event.key)?.id;
}
