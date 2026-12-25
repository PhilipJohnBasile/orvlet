// Multi-select for sidebar task rows (specs/sidebar-organization.md, "Multi-select and bulk
// actions"). Window-local renderer state, never persisted. Keys are task entity keys
// (`<project identity>::<taskId>`), so equal task ids in different projects never collide.
import { create } from "zustand";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";

/** What a bulk action needs to reach a task through its own workspace services. */
export interface TaskSelectionTarget {
  key: string;
  task: OrvletTaskMeta;
  remoteSessionId?: string;
  pinned: boolean;
}

export interface TaskSelectionState {
  /** Selected keys in selection order. */
  selectedKeys: string[];
  anchorKey: string | null;
  /** Visible rows per list (scope id → rows in display order), registered by each list. */
  scopes: Record<string, TaskSelectionTarget[]>;
}

export const EMPTY_TASK_SELECTION: TaskSelectionState = {
  selectedKeys: [],
  anchorKey: null,
  scopes: {},
};

export function buildTaskSelectionTarget(
  task: OrvletTaskMeta,
  options: { remoteSessionId?: string; pinned?: boolean } = {},
): TaskSelectionTarget {
  return {
    key: buildTaskEntityKey(task),
    task,
    ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
    pinned: options.pinned === true,
  };
}

/**
 * ⌘/Ctrl-click toggles, ⇧-click selects the anchor-to-row range inside the row's own list, a plain
 * click returns an empty selection (the caller then opens the task as before).
 */
export function applyTaskSelectionClick(
  state: TaskSelectionState,
  click: { scopeId: string; key: string; mode: "toggle" | "range" | "plain" },
): TaskSelectionState {
  if (click.mode === "plain") {
    return { ...state, selectedKeys: [], anchorKey: click.key };
  }
  if (click.mode === "toggle") {
    const selected = state.selectedKeys.includes(click.key)
      ? state.selectedKeys.filter((key) => key !== click.key)
      : [...state.selectedKeys, click.key];
    return { ...state, selectedKeys: selected, anchorKey: click.key };
  }
  const rows = state.scopes[click.scopeId] ?? [];
  const rowKeys = rows.map((row) => row.key);
  const targetIndex = rowKeys.indexOf(click.key);
  const anchorIndex = state.anchorKey ? rowKeys.indexOf(state.anchorKey) : -1;
  if (targetIndex < 0) {
    return state;
  }
  if (anchorIndex < 0) {
    // No anchor in this list: behave like a toggle that also sets the anchor.
    return applyTaskSelectionClick(state, { ...click, mode: "toggle" });
  }
  const [from, to] = anchorIndex <= targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
  const rangeKeys = rowKeys.slice(from, to + 1);
  const selected = [...state.selectedKeys];
  for (const key of rangeKeys) {
    if (!selected.includes(key)) selected.push(key);
  }
  // The anchor stays where it was so repeated ⇧-clicks extend from the same row.
  return { ...state, selectedKeys: selected };
}

/** Every row visible in the current view, in list order. */
export function selectAllVisibleTasks(state: TaskSelectionState): TaskSelectionState {
  const keys: string[] = [];
  for (const rows of Object.values(state.scopes)) {
    for (const row of rows) {
      if (!keys.includes(row.key)) keys.push(row.key);
    }
  }
  return { ...state, selectedKeys: keys };
}

/** Selected rows that are still visible somewhere; rows that left every list leave the selection. */
export function resolveSelectedTargets(state: TaskSelectionState): TaskSelectionTarget[] {
  const byKey = new Map<string, TaskSelectionTarget>();
  for (const rows of Object.values(state.scopes)) {
    for (const row of rows) {
      if (!byKey.has(row.key)) byKey.set(row.key, row);
    }
  }
  return state.selectedKeys.flatMap((key) => {
    const target = byKey.get(key);
    return target ? [target] : [];
  });
}

export function registerTaskSelectionScope(
  state: TaskSelectionState,
  scopeId: string,
  rows: TaskSelectionTarget[] | null,
): TaskSelectionState {
  const scopes = { ...state.scopes };
  if (rows) scopes[scopeId] = rows;
  else delete scopes[scopeId];
  const next = { ...state, scopes };
  const visibleKeys = new Set(Object.values(scopes).flatMap((scopeRows) => scopeRows.map((row) => row.key)));
  const selectedKeys = state.selectedKeys.filter((key) => visibleKeys.has(key));
  return selectedKeys.length === state.selectedKeys.length ? next : { ...next, selectedKeys };
}

interface TaskSelectionStore extends TaskSelectionState {
  click: (click: { scopeId: string; key: string; mode: "toggle" | "range" | "plain" }) => void;
  selectAll: () => void;
  clear: () => void;
  setScope: (scopeId: string, rows: TaskSelectionTarget[] | null) => void;
}

function pickState(store: TaskSelectionStore): TaskSelectionState {
  return { selectedKeys: store.selectedKeys, anchorKey: store.anchorKey, scopes: store.scopes };
}

export const useTaskSelectionStore = create<TaskSelectionStore>((set, get) => ({
  ...EMPTY_TASK_SELECTION,
  click: (click) => set(applyTaskSelectionClick(pickState(get()), click)),
  selectAll: () => set(selectAllVisibleTasks(pickState(get()))),
  clear: () => {
    if (get().selectedKeys.length > 0) set({ selectedKeys: [] });
  },
  setScope: (scopeId, rows) => set(registerTaskSelectionScope(pickState(get()), scopeId, rows)),
}));

export function getSelectedTaskTargets(): TaskSelectionTarget[] {
  return resolveSelectedTargets(pickState(useTaskSelectionStore.getState()));
}
