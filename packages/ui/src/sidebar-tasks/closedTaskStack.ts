// Per-window stack of tasks archived from this window's sidebar (specs/sidebar-organization.md,
// "Reopen closed task"). Renderer memory only: each window has its own renderer, so the stack is
// per window and is gone after a reload.
import { create } from "zustand";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";

export const MAX_CLOSED_TASKS = 20;

export interface ClosedTaskEntry {
  key: string;
  taskId: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** The row as it was archived; used for the unarchive cache update. */
  task: OrvletTaskMeta;
}

export function pushClosedTask(
  stack: readonly ClosedTaskEntry[],
  entry: Omit<ClosedTaskEntry, "key">,
): ClosedTaskEntry[] {
  const key = buildTaskEntityKey(entry);
  const next = stack.filter((current) => current.key !== key);
  next.push({ ...entry, key });
  return next.slice(-MAX_CLOSED_TASKS);
}

export function removeClosedTask(
  stack: readonly ClosedTaskEntry[],
  key: string,
): ClosedTaskEntry[] {
  return stack.filter((entry) => entry.key !== key);
}

interface ClosedTaskStackState {
  entries: ClosedTaskEntry[];
  push: (entry: Omit<ClosedTaskEntry, "key">) => void;
  /** Forget a task that was reopened, undone or deleted. */
  forget: (key: string) => void;
  /** The most recent entry, removed from the stack. */
  pop: () => ClosedTaskEntry | null;
}

export const useClosedTaskStackStore = create<ClosedTaskStackState>((set, get) => ({
  entries: [],
  push: (entry) => set({ entries: pushClosedTask(get().entries, entry) }),
  forget: (key) => {
    if (get().entries.some((entry) => entry.key === key)) {
      set({ entries: removeClosedTask(get().entries, key) });
    }
  },
  pop: () => {
    const entries = get().entries;
    const last = entries.at(-1) ?? null;
    if (last) set({ entries: entries.slice(0, -1) });
    return last;
  },
}));
