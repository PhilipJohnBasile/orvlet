// Renderer mirror of the Local Host's pull request watches (specs/pull-request-watch.md). The Host
// owns the records; this store only holds the last list and change events for rendering. One
// PullRequestWatchCoordinator per window keeps it current.
import { useMemo } from "react";
import { create } from "zustand";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import {
  resolvePullRequestWatchWorkspaceKey,
  type PullRequestWatchView,
} from "@orvlet/shared";

export interface PullRequestWatchStoreState {
  /** watchId → view */
  watches: Record<string, PullRequestWatchView>;
  /** Whether the Host provides the watch service in this window. */
  available: boolean;
  replaceAll(views: readonly PullRequestWatchView[]): void;
  upsert(view: PullRequestWatchView): void;
  remove(watchId: string): void;
  setAvailable(available: boolean): void;
}

export const usePullRequestWatchStore = create<PullRequestWatchStoreState>((set) => ({
  watches: {},
  available: false,
  replaceAll: (views) =>
    set({ watches: Object.fromEntries(views.map((view) => [view.watchId, view])) }),
  upsert: (view) => set((state) => ({ watches: { ...state.watches, [view.watchId]: view } })),
  remove: (watchId) =>
    set((state) => {
      if (!(watchId in state.watches)) return state;
      const next = { ...state.watches };
      delete next[watchId];
      return { watches: next };
    }),
  setAvailable: (available) => set({ available }),
}));

export function findTaskWatch(
  watches: Record<string, PullRequestWatchView>,
  ref: { workspacePath: string; workspaceIdentity?: string | null; taskId: string },
): PullRequestWatchView | null {
  const workspaceKey = resolvePullRequestWatchWorkspaceKey({
    workspacePath: ref.workspacePath,
    ...(ref.workspaceIdentity ? { workspaceIdentity: ref.workspaceIdentity } : {}),
  });
  for (const view of Object.values(watches)) {
    if (view.workspaceKey === workspaceKey && view.taskId === ref.taskId) return view;
  }
  return null;
}

export function useTaskPullRequestWatch(ref: {
  workspacePath: string;
  workspaceIdentity?: string | null;
  taskId: string | null | undefined;
}): PullRequestWatchView | null {
  const { workspacePath, workspaceIdentity, taskId } = ref;
  return usePullRequestWatchStore((state) =>
    taskId ? findTaskWatch(state.watches, { workspacePath, workspaceIdentity, taskId }) : null,
  );
}

/**
 * Entity keys of the tasks that are snoozed until their pull request changes (row 3075). A watch that is
 * paused (an error, or the user) shows its task again so a snooze can never hide a task for good.
 */
export function snoozedTaskKeys(watches: Record<string, PullRequestWatchView>): Set<string> {
  const keys = new Set<string>();
  for (const view of Object.values(watches)) {
    if (view.snooze?.state !== "snoozed" || view.paused) continue;
    keys.add(
      buildTaskEntityKey({
        taskId: view.taskId,
        workspacePath: view.workspacePath,
        ...(view.workspaceIdentity ? { workspaceIdentity: view.workspaceIdentity } : {}),
      }),
    );
  }
  return keys;
}

export function useSnoozedTaskKeys(): ReadonlySet<string> {
  const watches = usePullRequestWatchStore((state) => state.watches);
  return useMemo(() => snoozedTaskKeys(watches), [watches]);
}
