import type { SidebarTaskView } from "@/lib/sidebarTaskPreferences.js";

/** The single View menu (specs/sidebar-organization.md): three views, Sort in every view. */
export const SIDEBAR_VIEW_MENU_OPTIONS: ReadonlyArray<{ value: SidebarTaskView; labelId: string }> = [
  { value: "folders", labelId: "workspaceSidebar.viewFolders" },
  { value: "collections", labelId: "workspaceSidebar.viewCollections" },
  { value: "timeline", labelId: "workspaceSidebar.organizeChronologicalList" },
];

export const SIDEBAR_SORT_MENU_OPTIONS = [
  { value: "updated", labelId: "workspaceSidebar.sortByUpdated" },
  { value: "created", labelId: "workspaceSidebar.sortByCreated" },
] as const;

export function resolveSidebarViewMenuPresentation(params: { archived: boolean }): {
  showViewOptions: boolean;
  showSortOptions: true;
  triggerLabelId: string;
} {
  // Archived tasks are one flat list, so the View control is hidden there and only Sort remains.
  return params.archived
    ? { showViewOptions: false, showSortOptions: true, triggerLabelId: "workspaceSidebar.archivedSortOptions" }
    : { showViewOptions: true, showSortOptions: true, triggerLabelId: "workspaceSidebar.taskViewOptions" };
}

export function isSidebarTaskViewValue(value: string): value is SidebarTaskView {
  return SIDEBAR_VIEW_MENU_OPTIONS.some((option) => option.value === value);
}
