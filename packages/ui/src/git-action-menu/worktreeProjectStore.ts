// Renderer projection of which open local projects are Orvlet-managed worktrees
// (specs/worktrees.md, "Worktree projects in the sidebar"). The Host's listWorktrees answer is the
// only source; this store caches it per local workspace path so the sidebar asks once per tab.
import { useEffect } from "react";
import { create } from "zustand";
import type { IGitService } from "@orvlet/services";
import { logger } from "../logger.js";
import {
  isWorktreeProjectCandidate,
  resolveWorktreeProjectInfo,
  type WorktreeProjectInfo,
  type WorktreeProjectTabLike,
} from "./worktreeProjectModel.js";

interface WorktreeProjectStoreState {
  /** Local workspace path → worktree facts, or `null` when the Host says it is not a managed worktree. */
  infoByPath: Record<string, WorktreeProjectInfo | null>;
  setInfo: (workspacePath: string, info: WorktreeProjectInfo | null) => void;
  forget: (workspacePath: string) => void;
}

export const useWorktreeProjectStore = create<WorktreeProjectStoreState>((set) => ({
  infoByPath: {},
  setInfo: (workspacePath, info) =>
    set((state) =>
      state.infoByPath[workspacePath] === info
        ? state
        : { infoByPath: { ...state.infoByPath, [workspacePath]: info } },
    ),
  forget: (workspacePath) =>
    set((state) => {
      if (!(workspacePath in state.infoByPath)) return state;
      const next = { ...state.infoByPath };
      delete next[workspacePath];
      return { infoByPath: next };
    }),
}));

const inFlight = new Set<string>();

/**
 * Asks the local Host once per candidate tab whether it is a managed worktree. Candidates are local
 * tabs with the managed path layout; everything else is never queried.
 */
export function useWorktreeProjectDetection(
  tabs: readonly WorktreeProjectTabLike[],
  gitService: Pick<IGitService, "listWorktrees"> | null | undefined,
): void {
  const known = useWorktreeProjectStore((state) => state.infoByPath);
  useEffect(() => {
    if (!gitService) return;
    for (const tab of tabs) {
      const path = tab.workspacePath;
      if (!isWorktreeProjectCandidate(tab) || path in known || inFlight.has(path)) continue;
      inFlight.add(path);
      void gitService
        .listWorktrees({ workspacePath: path, includeDirtyState: false })
        .then((list) => useWorktreeProjectStore.getState().setInfo(path, resolveWorktreeProjectInfo(list)))
        .catch(() => {
          // A missing or non-Git folder is simply not a worktree project.
          logger.debug("[WorktreeProjects] Worktree lookup failed", { workspacePath: path });
          useWorktreeProjectStore.getState().setInfo(path, null);
        })
        .finally(() => inFlight.delete(path));
    }
  }, [gitService, known, tabs]);
}
