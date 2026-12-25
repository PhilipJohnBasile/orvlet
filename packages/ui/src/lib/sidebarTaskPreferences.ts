import type { BrowserStorageLike } from "@/lib/browserEnvironment.js";
import { getSafeLocalStorage } from "@/lib/browserEnvironment.js";

/** Legacy stored value; still written so an older build reading the same profile keeps working. */
export type SidebarTaskOrganizeBy = "grouped" | "project" | "chronological";
/** The sidebar arrangement chosen in the View menu (specs/sidebar-organization.md). */
export type SidebarTaskView = "folders" | "collections" | "timeline";
export type SidebarTaskSortBy = "created" | "updated";

export const SIDEBAR_TASK_VIEWS: readonly SidebarTaskView[] = ["folders", "collections", "timeline"];

interface SidebarTaskPreferences {
  view: SidebarTaskView;
  sortBy: SidebarTaskSortBy;
}

const SIDEBAR_TASK_PREFERENCES_STORAGE_KEY = "orvlet-sidebar-task-preferences";

const DEFAULT_SIDEBAR_TASK_PREFERENCES: SidebarTaskPreferences = {
  view: "folders",
  sortBy: "updated",
};

const VIEW_BY_LEGACY_ORGANIZE_BY: Record<SidebarTaskOrganizeBy, SidebarTaskView> = {
  grouped: "collections",
  project: "folders",
  chronological: "timeline",
};

const LEGACY_ORGANIZE_BY_BY_VIEW: Record<SidebarTaskView, SidebarTaskOrganizeBy> = {
  collections: "grouped",
  folders: "project",
  timeline: "chronological",
};

function isSidebarTaskView(value: unknown): value is SidebarTaskView {
  return value === "folders" || value === "collections" || value === "timeline";
}

function isSidebarTaskSortBy(value: unknown): value is SidebarTaskSortBy {
  return value === "created" || value === "updated";
}

/** Maps a stored preference tolerantly: a new `view` wins, then the legacy `organizeBy`, then Folders. */
export function resolveSidebarTaskView(stored: {
  view?: unknown;
  organizeBy?: unknown;
}): SidebarTaskView {
  if (isSidebarTaskView(stored.view)) {
    return stored.view;
  }
  if (
    typeof stored.organizeBy === "string" &&
    Object.hasOwn(VIEW_BY_LEGACY_ORGANIZE_BY, stored.organizeBy)
  ) {
    return VIEW_BY_LEGACY_ORGANIZE_BY[stored.organizeBy as SidebarTaskOrganizeBy];
  }
  return DEFAULT_SIDEBAR_TASK_PREFERENCES.view;
}

export function toLegacySidebarTaskOrganizeBy(view: SidebarTaskView): SidebarTaskOrganizeBy {
  return LEGACY_ORGANIZE_BY_BY_VIEW[view];
}

export function readSidebarTaskPreferences(
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
): SidebarTaskPreferences {
  let rawValue: string | null = null;
  try {
    rawValue = storage?.getItem(SIDEBAR_TASK_PREFERENCES_STORAGE_KEY) ?? null;
  } catch {
    rawValue = null;
  }
  if (!rawValue) {
    return DEFAULT_SIDEBAR_TASK_PREFERENCES;
  }

  try {
    const parsed = JSON.parse(rawValue) as { view?: unknown; organizeBy?: unknown; sortBy?: unknown };
    if (!parsed || typeof parsed !== "object") {
      return DEFAULT_SIDEBAR_TASK_PREFERENCES;
    }
    return {
      view: resolveSidebarTaskView(parsed),
      sortBy: isSidebarTaskSortBy(parsed.sortBy)
        ? parsed.sortBy
        : DEFAULT_SIDEBAR_TASK_PREFERENCES.sortBy,
    };
  } catch {
    return DEFAULT_SIDEBAR_TASK_PREFERENCES;
  }
}

/** Keeps the fields task triage stores under the same key when the View preference is written. */
function readTaskArrangementFields(storage: BrowserStorageLike | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(SIDEBAR_TASK_PREFERENCES_STORAGE_KEY) ?? "null");
    if (!parsed || typeof parsed !== "object") return {};
    const { sortMode, attentionOnly, projectFilter } = parsed as {
      sortMode?: unknown;
      attentionOnly?: unknown;
      projectFilter?: unknown;
    };
    return {
      ...(sortMode !== undefined ? { sortMode } : {}),
      ...(attentionOnly !== undefined ? { attentionOnly } : {}),
      ...(projectFilter !== undefined ? { projectFilter } : {}),
    };
  } catch {
    return {};
  }
}

export function persistSidebarTaskPreferences(
  preferences: SidebarTaskPreferences,
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
) {
  // timeline/ ordering only exists before setting WorkspaceSidebar's React state and R.
  // After an update or restart, it returns to the default project/updated, so users think the timeline setting did not take effect.
  // Here we unify local preferences so that the desktop and Web clients can restore the same sidebar display mode.
  try {
    storage?.setItem(
      SIDEBAR_TASK_PREFERENCES_STORAGE_KEY,
      JSON.stringify({
        // Task triage's sort mode and attention filter share this key (sidebar-tasks/taskArrangement.ts).
        ...readTaskArrangementFields(storage),
        view: preferences.view,
        organizeBy: toLegacySidebarTaskOrganizeBy(preferences.view),
        sortBy: preferences.sortBy,
      }),
    );
  } catch {
    // In limited browsers or SSR, the testing storage may not be writable; a preference write failure must not block sidebar interaction.
  }
}
