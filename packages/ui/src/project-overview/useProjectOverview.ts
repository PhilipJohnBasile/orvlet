import { useEffect, useMemo, useState } from "react";
import type { PullRequestWatchView } from "@orvlet/shared";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { tasksFromSessionsIndexes } from "@/lib/waitingApprovals.js";
import {
  buildProjectOverview,
  type OverviewTaskLike,
  type ProjectNotificationContext,
  type ProjectOverview,
} from "@/project-overview/projectOverviewModel.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";

/** The latest watched pull requests per project, kept for the notification path (which has no hook). */
const latestWatchesByWorkspace = new Map<string, readonly PullRequestWatchView[]>();

/**
 * The context the project's notifications are built from (ledger row 1837): which lead a worker belongs
 * to and the lead's current overview, from the task index cache, the live sessions index and the last
 * watched pull requests this window read.
 */
export function readProjectNotificationContext(): ProjectNotificationContext {
  const metas = Object.values(useTaskQueryCacheStore.getState().taskMetaByEntityKey);
  const livePending = readLivePending();
  const byTaskId = new Map(metas.map((task) => [task.taskId, task]));
  return {
    leadOf(taskId) {
      const worker = byTaskId.get(taskId);
      const lead = worker?.parentTaskId ? byTaskId.get(worker.parentTaskId) : undefined;
      // Only a lead that opted into the worker workflow or runs worker threads is a project; a task nested
      // by another agent turn (a fork child) keeps its own notification.
      if (!worker || !lead || !isWorkerThread(worker)) return undefined;
      return { taskId: lead.taskId, title: lead.title };
    },
    overviewOf(leadTaskId) {
      const lead = byTaskId.get(leadTaskId);
      const tasks = metas
        .filter((task) => task.parentTaskId === leadTaskId && isWorkerThread(task))
        .map((task) => {
          const live = livePending.get(task.taskId);
          return live ? { ...task, pendingInteraction: live } : task;
        });
      return buildProjectOverview({
        leadTaskId,
        workspacePath: lead?.workspacePath ?? "",
        ...(lead?.workspaceIdentity ? { workspaceIdentity: lead.workspaceIdentity } : {}),
        tasks,
        watches: lead ? (latestWatchesByWorkspace.get(lead.workspaceIdentity?.trim() || lead.workspacePath) ?? []) : [],
      });
    },
  };
}

/** A worker thread started by a lead (`app_start_worker` records a start receipt and a review workflow). */
function isWorkerThread(task: Pick<OverviewTaskLike, "workerWorkflow"> & { workerStartReceipt?: unknown }): boolean {
  return task.workerWorkflow !== undefined || task.workerStartReceipt !== undefined;
}

/** Live pending approvals/questions by task (the sessions index), which the task index metadata lags behind. */
function readLivePending(): Map<string, OverviewTaskLike["pendingInteraction"]> {
  return new Map(tasksFromSessionsIndexes(listLiveSessionsIndexes()).map((task) => [task.taskId, task.pendingInteraction]));
}

/**
 * The lead task's Overview: its direct worker threads from the task index (`parentTaskId`), their live
 * pending approvals from the sessions index, and the project's watched pull requests.
 */
export function useProjectOverview(params: { leadTaskId: string; workspacePath: string; workspaceIdentity?: string }): ProjectOverview {
  const { leadTaskId, workspacePath, workspaceIdentity } = params;
  const metaByKey = useTaskQueryCacheStore((state) => state.taskMetaByEntityKey);
  const [livePending, setLivePending] = useState(readLivePending);
  const [watches, setWatches] = useState<readonly PullRequestWatchView[]>([]);
  const watchService = useOptionalBaseWorkspaceServices()?.pullRequestWatchService ?? null;

  useEffect(() => {
    const update = () => setLivePending(readLivePending());
    update();
    return observeAllSessionsIndexes(update);
  }, []);

  useEffect(() => {
    if (!watchService) return;
    let disposed = false;
    const scope = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
    const load = () =>
      void watchService.listWatches(scope).then(
        (next) => {
          latestWatchesByWorkspace.set(workspaceIdentity?.trim() || workspacePath, next);
          if (!disposed) setWatches(next);
        },
        () => undefined,
      );
    load();
    const subscription = watchService.onDidChangeWatch(load);
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [watchService, workspaceIdentity, workspacePath]);

  return useMemo(() => {
    const tasks: OverviewTaskLike[] = Object.values(metaByKey)
      .filter((task) => task.parentTaskId === leadTaskId && isWorkerThread(task))
      .map((task) => {
        const live = livePending.get(task.taskId);
        return live ? { ...task, pendingInteraction: live } : task;
      });
    return buildProjectOverview({ leadTaskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), tasks, watches });
  }, [leadTaskId, livePending, metaByKey, watches, workspaceIdentity, workspacePath]);
}
