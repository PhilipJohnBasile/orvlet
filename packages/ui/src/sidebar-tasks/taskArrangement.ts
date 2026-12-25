// Sort mode and Needs attention filter for the sidebar task lists (specs/sidebar-organization.md,
// "Sort modes and the Needs attention filter"). One owner: this store. It shares the
// `orvlet-sidebar-task-preferences` key with the View preference; writes merge so neither side
// drops the other's fields.
import { create } from "zustand";
import type { OrvletTaskMeta } from "@orvlet/shared";
import type { BrowserStorageLike } from "@/lib/browserEnvironment.js";
import { getSafeLocalStorage } from "@/lib/browserEnvironment.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { filterTasksNeedingAttention, sortTasksByAttention } from "@/sidebar-tasks/taskAttention.js";
import { applyManualTaskOrder, type ManualTaskOrder } from "@/sidebar-tasks/taskManualOrder.js";

export type SidebarTaskSortMode = "updated" | "created" | "attention" | "manual";

export interface SidebarTaskArrangement {
  sortMode: SidebarTaskSortMode;
  attentionOnly: boolean;
  /** Chosen project identities (row 3069); empty shows every project. */
  projectFilter: readonly string[];
}

export const SIDEBAR_TASK_PREFERENCES_KEY = "orvlet-sidebar-task-preferences";

export const DEFAULT_SIDEBAR_TASK_ARRANGEMENT: SidebarTaskArrangement = {
  sortMode: "updated",
  attentionOnly: false,
  projectFilter: [],
};

const MAX_PROJECT_FILTER_ENTRIES = 50;

/** The project identity of a task or workspace tab: identity first, never a path alone when one exists. */
export function projectIdentityOf(input: {
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return input.workspaceIdentity?.trim() || input.workspacePath;
}

/** Tolerant normalization of a stored or incoming project filter. */
export function normalizeProjectFilter(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed) seen.add(trimmed);
    if (seen.size >= MAX_PROJECT_FILTER_ENTRIES) break;
  }
  return [...seen];
}

/** Tasks in one of the chosen projects; an empty selection keeps every task. */
export function filterTasksByProjects<T extends OrvletTaskMeta>(
  tasks: readonly T[],
  projectFilter: readonly string[] | undefined,
): T[] {
  if (!projectFilter || projectFilter.length === 0) return [...tasks];
  const chosen = new Set(projectFilter);
  return tasks.filter((task) => chosen.has(projectIdentityOf(task)));
}

/** The two extra sort modes; Updated and Created stay in SIDEBAR_SORT_MENU_OPTIONS. */
export const SIDEBAR_TRIAGE_SORT_MENU_OPTIONS: ReadonlyArray<{
  value: Extract<SidebarTaskSortMode, "attention" | "manual">;
  labelId: string;
}> = [
  { value: "attention", labelId: "workspaceSidebar.sortNeedsAttention" },
  { value: "manual", labelId: "workspaceSidebar.sortManual" },
];

export function isSidebarTaskSortMode(value: unknown): value is SidebarTaskSortMode {
  return value === "updated" || value === "created" || value === "attention" || value === "manual";
}

function readStoredObject(storage: BrowserStorageLike | null): Record<string, unknown> {
  try {
    const raw = storage?.getItem(SIDEBAR_TASK_PREFERENCES_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Tolerant read: a valid `sortMode` wins, then the legacy `sortBy`, then Updated. */
export function readSidebarTaskArrangement(
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
): SidebarTaskArrangement {
  const stored = readStoredObject(storage);
  const sortMode = isSidebarTaskSortMode(stored.sortMode)
    ? stored.sortMode
    : stored.sortBy === "created" || stored.sortBy === "updated"
      ? stored.sortBy
      : DEFAULT_SIDEBAR_TASK_ARRANGEMENT.sortMode;
  return {
    sortMode,
    attentionOnly: stored.attentionOnly === true,
    projectFilter: normalizeProjectFilter(stored.projectFilter),
  };
}

/** Merges into the shared key; `sortBy` stays a value older builds understand. */
export function persistSidebarTaskArrangement(
  arrangement: SidebarTaskArrangement,
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
): void {
  const stored = readStoredObject(storage);
  const legacySortBy =
    arrangement.sortMode === "created" || arrangement.sortMode === "updated"
      ? arrangement.sortMode
      : stored.sortBy === "created"
        ? "created"
        : "updated";
  try {
    storage?.setItem(
      SIDEBAR_TASK_PREFERENCES_KEY,
      JSON.stringify({
        ...stored,
        sortBy: legacySortBy,
        sortMode: arrangement.sortMode,
        attentionOnly: arrangement.attentionOnly,
        projectFilter: normalizeProjectFilter(arrangement.projectFilter),
      }),
    );
  } catch {
    // A preference write failure must not block sidebar interaction.
  }
}

interface SidebarTaskArrangementState extends SidebarTaskArrangement {
  setSortMode: (sortMode: SidebarTaskSortMode) => void;
  setAttentionOnly: (attentionOnly: boolean) => void;
  toggleProjectFilter: (projectIdentity: string) => void;
  clearProjectFilter: () => void;
}

export const useSidebarTaskArrangementStore = create<SidebarTaskArrangementState>((set, get) => ({
  ...readSidebarTaskArrangement(),
  setSortMode: (sortMode) => {
    if (get().sortMode === sortMode) return;
    set({ sortMode });
    persistSidebarTaskArrangement({
      sortMode,
      attentionOnly: get().attentionOnly,
      projectFilter: get().projectFilter,
    });
  },
  setAttentionOnly: (attentionOnly) => {
    if (get().attentionOnly === attentionOnly) return;
    set({ attentionOnly });
    persistSidebarTaskArrangement({
      sortMode: get().sortMode,
      attentionOnly,
      projectFilter: get().projectFilter,
    });
  },
  toggleProjectFilter: (projectIdentity) => {
    const identity = projectIdentity.trim();
    if (!identity) return;
    const current = get().projectFilter;
    const projectFilter = current.includes(identity)
      ? current.filter((entry) => entry !== identity)
      : normalizeProjectFilter([...current, identity]);
    set({ projectFilter });
    persistSidebarTaskArrangement({
      sortMode: get().sortMode,
      attentionOnly: get().attentionOnly,
      projectFilter,
    });
  },
  clearProjectFilter: () => {
    if (get().projectFilter.length === 0) return;
    set({ projectFilter: [] });
    persistSidebarTaskArrangement({
      sortMode: get().sortMode,
      attentionOnly: get().attentionOnly,
      projectFilter: [],
    });
  },
}));

/**
 * The rows one list shows, in order: optional attention filter, then the sort mode. The incoming
 * order is the list's Updated/Created order; it is kept inside an attention rank, for tasks without
 * a manual position, and as the whole order for Updated and Created.
 */
export function arrangeSidebarTasks<T extends OrvletTaskMeta>(
  tasks: readonly T[],
  params: {
    sortMode: SidebarTaskSortMode;
    attentionOnly: boolean;
    manualOrder?: ManualTaskOrder | null;
    projectFilter?: readonly string[];
    /** Entity keys of snoozed tasks (row 3075); they leave the list until their pull request changes. */
    snoozedTaskKeys?: ReadonlySet<string>;
  },
): T[] {
  const awake =
    params.snoozedTaskKeys && params.snoozedTaskKeys.size > 0
      ? tasks.filter((task) => !params.snoozedTaskKeys!.has(buildTaskEntityKey(task)))
      : tasks;
  const inProjects = filterTasksByProjects(awake, params.projectFilter);
  const visible = params.attentionOnly ? filterTasksNeedingAttention(inProjects) : inProjects;
  if (params.sortMode === "attention") {
    return sortTasksByAttention(visible);
  }
  if (params.sortMode === "manual") {
    return applyManualTaskOrder(visible, params.manualOrder);
  }
  return visible;
}
