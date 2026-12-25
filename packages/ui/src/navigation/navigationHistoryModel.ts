// Pure bounded tab/task navigation history stack (Wave 11E #20).

export interface NavigationHistoryEntry {
  tabId: string;
  taskId: string | null;
}

export interface NavigationHistoryState {
  entries: readonly NavigationHistoryEntry[];
  index: number;
}

export const MAX_NAVIGATION_HISTORY_ENTRIES = 50;

export function createNavigationHistory(
  initial?: NavigationHistoryEntry,
): NavigationHistoryState {
  return initial ? { entries: [initial], index: 0 } : { entries: [], index: -1 };
}

export function isSameNavigationEntry(
  left: NavigationHistoryEntry | undefined,
  right: NavigationHistoryEntry | undefined,
): boolean {
  if (!left || !right) return false;
  return left.tabId === right.tabId && left.taskId === right.taskId;
}

export function pushNavigationHistory(
  state: NavigationHistoryState,
  entry: NavigationHistoryEntry,
  maxEntries: number = MAX_NAVIGATION_HISTORY_ENTRIES,
): NavigationHistoryState {
  const current = state.index >= 0 ? state.entries[state.index] : undefined;
  if (isSameNavigationEntry(current, entry)) return state;

  const base = state.index >= 0 ? state.entries.slice(0, state.index + 1) : [];
  const nextEntries = [...base, entry];
  const overflow = Math.max(0, nextEntries.length - maxEntries);
  const trimmed = overflow > 0 ? nextEntries.slice(overflow) : nextEntries;
  return {
    entries: trimmed,
    index: trimmed.length - 1,
  };
}

export function canNavigateBack(state: NavigationHistoryState): boolean {
  return state.index > 0;
}

export function canNavigateForward(state: NavigationHistoryState): boolean {
  return state.index >= 0 && state.index < state.entries.length - 1;
}

export function stepNavigationHistory(
  state: NavigationHistoryState,
  direction: "back" | "forward",
): { state: NavigationHistoryState; target: NavigationHistoryEntry | null } {
  const delta = direction === "back" ? -1 : 1;
  const nextIndex = state.index + delta;
  if (nextIndex < 0 || nextIndex >= state.entries.length) {
    return { state, target: null };
  }
  return {
    state: { entries: state.entries, index: nextIndex },
    target: state.entries[nextIndex] ?? null,
  };
}
