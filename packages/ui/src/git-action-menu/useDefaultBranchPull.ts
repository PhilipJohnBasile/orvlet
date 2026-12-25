// Keep the default branch current (specs/worktrees.md, row 3040): the sidebar asks the project's Host
// to fast-forward the default-branch checkout once when the project opens (if the Git setting is on)
// and on request from the project menu. The Host decides and explains; nothing here retries.
import { useCallback, useEffect, useRef } from "react";
import { create } from "zustand";
import type { GitDefaultBranchPullResult } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useWorkspaceTaskRunning } from "@/git-action-menu/useWorkspaceTaskRunning.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

interface PullNote {
  result: GitDefaultBranchPullResult;
  at: number;
}

export const useDefaultBranchPullStore = create<{
  notes: Record<string, PullNote>;
  record: (key: string, result: GitDefaultBranchPullResult) => void;
}>((set) => ({
  notes: {},
  record: (key, result) => set((state) => ({ notes: { ...state.notes, [key]: { result, at: Date.now() } } })),
}));

export function useDefaultBranchPull(project: {
  workspacePath: string;
  workspaceIdentity?: string | undefined;
  remoteSessionId?: string | undefined;
  remoteTarget?: unknown;
  /** Local, non-worktree projects only. */
  eligible: boolean;
  /** Settings → Git → Pull the default branch automatically. */
  automatic: boolean;
}): { pullNow: () => Promise<void>; note: GitDefaultBranchPullResult | null } {
  const services = useWorkspaceServices(
    project.workspacePath,
    project.remoteSessionId,
    project.workspaceIdentity,
    project.remoteTarget,
  );
  const key = project.workspaceIdentity?.trim() || project.workspacePath;
  const taskRunning = useWorkspaceTaskRunning(project.workspacePath, project.workspaceIdentity);
  const note = useDefaultBranchPullStore((state) => state.notes[key]?.result ?? null);
  const record = useDefaultBranchPullStore((state) => state.record);
  const taskRunningRef = useRef(taskRunning);
  taskRunningRef.current = taskRunning;

  const run = useCallback(
    async (announce: boolean) => {
      try {
        const result = await services.gitService.autoPullDefaultBranch({
          workspacePath: project.workspacePath,
          ...(project.workspaceIdentity?.trim() ? { workspaceIdentity: project.workspaceIdentity } : {}),
          ...(project.remoteSessionId ? { remoteSessionId: project.remoteSessionId } : {}),
          taskRunning: taskRunningRef.current,
        });
        record(key, result);
        if (announce || result.status === "updated" || result.status === "failed") toast(result.message);
      } catch (error) {
        logger.warn("[DefaultBranchPull] Could not update the default branch", {
          message: error instanceof Error ? error.message : String(error),
        });
        if (announce) toast("The default branch could not be updated.");
      }
    },
    [key, project.remoteSessionId, project.workspaceIdentity, project.workspacePath, record, services.gitService],
  );

  // Once per mounted project when the setting is on; a skip is shown on the project's hover card.
  const ranFor = useRef<string | null>(null);
  useEffect(() => {
    if (!project.eligible || !project.automatic || ranFor.current === key) return;
    ranFor.current = key;
    void run(false);
  }, [key, project.automatic, project.eligible, run]);

  const pullNow = useCallback(() => run(true), [run]);
  return { pullNow, note };
}
