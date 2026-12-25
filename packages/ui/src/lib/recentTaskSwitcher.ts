// Most-recently-used tasks of this window and the Ctrl+Tab switcher state
// (specs/task-quick-actions.md §4). Window-local and never persisted; the pure functions are tested.
import { create } from "zustand";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";

export const RECENT_TASK_LIMIT = 20;

export interface RecentTaskEntry {
  /** Task entity key `<project identity>::<taskId>`; a remote task never merges with a local one. */
  key: string;
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Title when the task was last open, for the switcher. */
  title?: string;
}

export function buildRecentTaskKey(entry: {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return buildTaskEntityKey(entry);
}

/** Moves `entry` to the front, drops duplicates and keeps at most `limit` entries. */
export function recordRecentTask(
  list: readonly RecentTaskEntry[],
  entry: Omit<RecentTaskEntry, "key">,
  limit: number = RECENT_TASK_LIMIT,
): RecentTaskEntry[] {
  const key = buildRecentTaskKey(entry);
  const next: RecentTaskEntry = {
    key,
    taskId: entry.taskId,
    workspacePath: entry.workspacePath,
    ...(entry.workspaceIdentity?.trim() ? { workspaceIdentity: entry.workspaceIdentity } : {}),
    ...(entry.title ? { title: entry.title } : {}),
  };
  return [next, ...list.filter((item) => item.key !== key)].slice(0, limit);
}

/** Selection after one step of the switcher, wrapping at both ends. */
export function stepRecentTaskSelection(
  index: number,
  length: number,
  direction: "next" | "previous",
): number {
  if (length <= 0) return 0;
  return direction === "next" ? (index + 1) % length : (index - 1 + length) % length;
}

/**
 * The selection when the switcher opens: the previous task for "next" (index 1), the oldest for
 * "previous". Null when there is no other task to switch to.
 */
export function initialRecentTaskSelection(
  length: number,
  direction: "next" | "previous",
): number | null {
  if (length < 2) return null;
  return direction === "next" ? 1 : length - 1;
}

/** True while none of the modifiers that can hold the switcher open is down. */
export function isSwitcherModifierReleased(event: {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}): boolean {
  return !event.ctrlKey && !event.metaKey && !event.altKey;
}

interface RecentTaskStoreState {
  entries: RecentTaskEntry[];
  record: (entry: Omit<RecentTaskEntry, "key">) => void;
  forget: (key: string) => void;
}

export const useRecentTaskStore = create<RecentTaskStoreState>((set) => ({
  entries: [],
  record: (entry) =>
    set((state) => {
      const first = state.entries[0];
      if (first?.key === buildRecentTaskKey(entry) && (!entry.title || first.title === entry.title)) return state;
      return { entries: recordRecentTask(state.entries, entry) };
    }),
  forget: (key) => set((state) => ({ entries: state.entries.filter((entry) => entry.key !== key) })),
}));
