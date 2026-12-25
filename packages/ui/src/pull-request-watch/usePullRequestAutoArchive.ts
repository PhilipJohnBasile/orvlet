// Auto-archive when a watched PR merges or closes (specs/task-quick-actions.md §2). The Host marks
// the watch pending; this window claims it (compare-and-set in the Host's store), applies the
// sidebar's archive guards without asking, archives with Undo, and reports what it did.
import { useEffect, useRef } from "react";
import type { IPullRequestWatchService } from "@orvlet/services";
import type {
  OrvletTaskMeta,
  PullRequestAutoArchiveOutcome,
  PullRequestWatchView,
} from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl, type IntlInstance } from "@/i18n/IntlProvider.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { logger } from "@/logger.js";
import {
  findTasksWithUncommittedChanges,
  resolveAutoArchiveDecision,
  resolveTaskArchiveRisks,
} from "@/sidebar-tasks/taskArchiveGuard.js";
import { archiveTaskTarget } from "@/sidebar-tasks/taskMutations.js";
import { useSidebarTaskActions } from "@/sidebar-tasks/useSidebarTaskActions.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";

const OUTCOME_MESSAGE: Record<Exclude<PullRequestAutoArchiveOutcome, "archived" | "task-missing">, string> = {
  "skipped-running": "taskQuickActions.autoArchiveSkippedRunning",
  "skipped-dirty": "taskQuickActions.autoArchiveSkippedDirty",
  "skipped-scheduled": "taskQuickActions.autoArchiveSkippedScheduled",
  failed: "taskQuickActions.autoArchiveFailed",
};

function stateText(view: PullRequestWatchView, intl: IntlInstance): string {
  return intl.formatMessage({
    id: view.paused?.reason === "closed" ? "taskQuickActions.prClosed" : "taskQuickActions.prMerged",
  });
}

export function usePullRequestAutoArchive(
  service: IPullRequestWatchService | null,
  watches: Record<string, PullRequestWatchView>,
): void {
  const { intl } = useOrvletIntl();
  const baseServices = useBaseWorkspaceServices();
  const { afterArchived } = useSidebarTaskActions();
  const inFlight = useRef(new Set<string>());

  useEffect(() => {
    if (!service) return;
    for (const view of Object.values(watches)) {
      if (view.autoArchive?.state !== "pending" || inFlight.current.has(view.watchId)) continue;
      inFlight.current.add(view.watchId);
      void handlePending(view).finally(() => inFlight.current.delete(view.watchId));
    }

    async function handlePending(view: PullRequestWatchView): Promise<void> {
      if (!service) return;
      const { claimed } = await service.claimAutoArchive({ watchId: view.watchId });
      if (!claimed) return;
      const report = (outcome: PullRequestAutoArchiveOutcome) =>
        service.reportAutoArchive({ watchId: view.watchId, outcome }).catch((error: unknown) => {
          logger.warn("[pr-watch] could not record the auto-archive outcome", error);
        });
      const values = { number: String(view.number), state: stateText(view, intl) };
      try {
        const ref = {
          taskId: view.taskId,
          workspacePath: view.workspacePath,
          ...(view.workspaceIdentity ? { workspaceIdentity: view.workspaceIdentity } : {}),
        };
        const task: OrvletTaskMeta | null =
          useTaskQueryCacheStore.getState().taskMetaByEntityKey[buildTaskEntityKey(ref)] ??
          (await baseServices.orvletTaskService.getTaskMeta(ref));
        if (!task) {
          await report("task-missing");
          return;
        }
        const dirty = await findTasksWithUncommittedChanges([task], baseServices.gitService);
        const decision = resolveAutoArchiveDecision(
          resolveTaskArchiveRisks(task, { hasUncommittedChanges: dirty.has(buildTaskEntityKey(task)) }),
        );
        if (decision !== "archive") {
          toast(intl.formatMessage({ id: OUTCOME_MESSAGE[decision] }, values), { variant: "info" });
          await report(decision);
          return;
        }
        await archiveTaskTarget({ task }, baseServices);
        afterArchived([{ task }], {
          message: intl.formatMessage(
            { id: "taskQuickActions.autoArchived" },
            { ...values, title: task.title || intl.formatMessage({ id: "taskList.untitled" }) },
          ),
        });
        await report("archived");
      } catch (error) {
        logger.warn("[pr-watch] auto-archive failed", error);
        toast(intl.formatMessage({ id: OUTCOME_MESSAGE.failed }, values));
        await report("failed");
      }
    }
  }, [afterArchived, baseServices, intl, service, watches]);
}
