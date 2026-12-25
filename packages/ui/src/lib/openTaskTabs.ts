// The window's session tab strip (specs/session-tab-strip.md): which tasks have tabs, in strip
// order, and which one is selected. Window-local and never saved; the pure functions are tested.
import { create } from "zustand";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";

export const MAX_OPEN_TASK_TABS = 12;

export interface OpenTaskTab {
  /** Task entity key `<project identity>::<taskId>`. */
  key: string;
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** When the tab was last selected (least recently used tabs are trimmed first). */
  usedAt: number;
}

export interface OpenTaskTabsState {
  tabs: OpenTaskTab[];
  selectedKey: string | null;
  /**
   * The selected tab being closed: it goes when the window shows the neighbour, however long that
   * takes. Until then it stays selected; selecting it again keeps it (`cancelPendingTabClose`).
   */
  pendingCloseKey?: string | null;
}


export type OpenTaskTarget = Pick<OpenTaskTab, "taskId" | "workspacePath" | "workspaceIdentity">;

function tabFor(target: OpenTaskTarget, now: number): OpenTaskTab {
  return {
    key: buildTaskEntityKey(target),
    taskId: target.taskId,
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity?.trim() ? { workspaceIdentity: target.workspaceIdentity } : {}),
    usedAt: now,
  };
}

/** Selects the task's tab, adding it after the previously selected tab when it has none. */
export function openTaskTab(
  input: OpenTaskTabsState,
  target: OpenTaskTarget,
  now: number,
  limit: number = MAX_OPEN_TASK_TABS,
): OpenTaskTabsState {
  const tab = tabFor(target, now);
  let state = input;
  // The window now shows another task: a tab waiting to close goes. The window showing the closing
  // task again changes nothing (the strip keeps the tab when the user selects it again).
  const pending = state.pendingCloseKey;
  if (pending && pending !== tab.key) {
    state = {
      tabs: state.tabs.filter((entry) => entry.key !== pending),
      selectedKey: state.selectedKey === pending ? null : state.selectedKey,
    };
  }
  const existing = state.tabs.findIndex((entry) => entry.key === tab.key);
  if (existing >= 0) {
    const tabs = state.tabs.map((entry, index) => (index === existing ? { ...entry, usedAt: now } : entry));
    return { tabs, selectedKey: tab.key, ...(pending === tab.key ? { pendingCloseKey: pending } : {}) };
  }
  const selectedIndex = state.selectedKey ? state.tabs.findIndex((entry) => entry.key === state.selectedKey) : -1;
  const at = selectedIndex >= 0 ? selectedIndex + 1 : state.tabs.length;
  let tabs = [...state.tabs.slice(0, at), tab, ...state.tabs.slice(at)];
  while (tabs.length > limit) {
    const victim = tabs
      .filter((entry) => entry.key !== tab.key)
      .reduce((oldest, entry) => (entry.usedAt < oldest.usedAt ? entry : oldest));
    tabs = tabs.filter((entry) => entry.key !== victim.key);
  }
  return { tabs, selectedKey: tab.key };
}

/**
 * Adds tabs for tasks the window did not open itself (passive reopen). Nothing is selected, existing
 * tabs are never duplicated or reordered, and no existing tab is trimmed: a target that would pass
 * the limit is skipped.
 */
export function addPassiveTaskTabs(
  state: OpenTaskTabsState,
  targets: readonly OpenTaskTarget[],
  now: number,
  limit: number = MAX_OPEN_TASK_TABS,
): OpenTaskTabsState {
  const tabs = [...state.tabs];
  for (const target of targets) {
    if (tabs.length >= limit) break;
    const tab = tabFor(target, now);
    if (tabs.some((entry) => entry.key === tab.key)) continue;
    // Passive tabs count as least recently used, so a later user open trims them first.
    tabs.push({ ...tab, usedAt: 0 });
  }
  return tabs.length === state.tabs.length ? state : { ...state, tabs };
}

/**
 * Closes a tab. An unselected tab goes at once. The selected tab stays selected and waits
 * (`pendingCloseKey`) while its neighbour (right, else left), returned as `open`, is opened by the
 * window; it goes when the window shows that task (`openTaskTab`). The only tab is never closed:
 * the task the window shows always has its tab.
 */
export function closeTaskTab(state: OpenTaskTabsState, key: string): { state: OpenTaskTabsState; open: OpenTaskTab | null } {
  const index = state.tabs.findIndex((entry) => entry.key === key);
  if (index < 0) return { state, open: null };
  if (state.selectedKey !== key) {
    return { state: { ...state, tabs: state.tabs.filter((entry) => entry.key !== key) }, open: null };
  }
  const neighbour = state.tabs[index + 1] ?? state.tabs[index - 1] ?? null;
  if (!neighbour) return { state, open: null };
  return { state: { ...state, pendingCloseKey: key }, open: neighbour };
}

/** The user selected the closing tab again: it stays, still selected. */
export function cancelPendingTabClose(state: OpenTaskTabsState, key: string): OpenTaskTabsState {
  return state.pendingCloseKey === key ? { tabs: state.tabs, selectedKey: state.selectedKey } : state;
}

export function forgetTaskTab(state: OpenTaskTabsState, key: string): OpenTaskTabsState {
  if (!state.tabs.some((entry) => entry.key === key)) return state;
  return {
    tabs: state.tabs.filter((entry) => entry.key !== key),
    selectedKey: state.selectedKey === key ? null : state.selectedKey,
    ...(state.pendingCloseKey && state.pendingCloseKey !== key ? { pendingCloseKey: state.pendingCloseKey } : {}),
  };
}

interface OpenTaskTabsStore extends OpenTaskTabsState {
  open(target: OpenTaskTarget): void;
  addPassive(targets: readonly OpenTaskTarget[]): void;
  close(key: string): OpenTaskTab | null;
  cancelPendingClose(key: string): void;
  forget(key: string): void;
}

/** The whole tab state (the store merges, so a pending close the new state drops must be cleared). */
function whole(state: OpenTaskTabsState): OpenTaskTabsState {
  return { tabs: state.tabs, selectedKey: state.selectedKey, pendingCloseKey: state.pendingCloseKey ?? null };
}

export const useOpenTaskTabsStore = create<OpenTaskTabsStore>((set, get) => ({
  tabs: [],
  selectedKey: null,
  pendingCloseKey: null,
  open: (target) => {
    const current = get();
    const key = buildTaskEntityKey(target);
    if (current.selectedKey === key && current.tabs.some((entry) => entry.key === key)) return;
    set(whole(openTaskTab(current, target, Date.now())));
  },
  addPassive: (targets) => set(whole(addPassiveTaskTabs(get(), targets, Date.now()))),
  close: (key) => {
    const result = closeTaskTab(get(), key);
    set(whole(result.state));
    return result.open;
  },
  cancelPendingClose: (key) => set(whole(cancelPendingTabClose(get(), key))),
  forget: (key) => set(whole(forgetTaskTab(get(), key))),
}));
