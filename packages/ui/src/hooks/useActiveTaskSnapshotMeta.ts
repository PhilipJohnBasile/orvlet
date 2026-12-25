import { useEffect, useState } from "react";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { useOrvletSessionService } from "@/hooks/useOrvletSessionService.js";
import { useServices } from "@/hooks/useServices.js";
import { orvletSessionSnapshotToTaskMeta } from "@/lib/orvletSessionProjection.js";
import { mapSessionSummaryToTaskMeta } from "@/v4/mapSessionSummaryToTaskMeta.js";
import { paneWorkspaceKey } from "@/v4/paneLayoutTree.js";
import {
  acquireSessionsIndex,
  releaseSessionsIndex,
  type SessionsIndexScope,
} from "@/v4/sessionsIndexRegistry.js";

function resolveImmediateActiveTaskSnapshotMeta(
  previousSnapshotMeta: OrvletTaskMeta | null,
  taskId: string | null,
  taskMetaFromLists?: OrvletTaskMeta | null,
) {
  if (!taskId || taskMetaFromLists) {
    return null;
  }

  // When switching to a pinned/archived task, if the target task is not initially in the list data source,
  // A new snapshot means you cannot continue the previous task until the snapshot meta is restored.
  // otherwise the Header will first show the old title, then be corrected by the outcome, feeling like "the name slowly and half shot."
  // Only the same taskId may reuse the old snapshot; it is cleared immediately when the task switches.
  return previousSnapshotMeta?.taskId === taskId ? previousSnapshotMeta : null;
}

/**
 * Provides a bottom-layer snapshot meta fallback for the currently active task.
 *
 * Archived tasks are not in the normal taskListCache / pinnedTasks data source,
 * so when opened directly, the App cannot get the title, provider, traceId, etc. from list metadata alone.
 * If the current task is not found in the list, read snapshot.meta once more as a display fallback.
 * Only for the currently active task, not archived tasks; otherwise return to the normal list.
 */
export function useActiveTaskSnapshotMeta(
  workspacePath: string,
  taskId: string | null,
  preferredRemoteSessionId?: string | null,
  workspaceIdentity?: string,
  taskMetaFromLists?: OrvletTaskMeta | null,
) {
  const orvletSessionService = useOrvletSessionService(
    workspacePath,
    preferredRemoteSessionId,
    workspaceIdentity,
  );
  const [snapshotMeta, setSnapshotMeta] = useState<OrvletTaskMeta | null>(null);

  useEffect(() => {
    let cancelled = false;

    setSnapshotMeta((currentSnapshotMeta) =>
      resolveImmediateActiveTaskSnapshotMeta(currentSnapshotMeta, taskId, taskMetaFromLists),
    );

    if (!taskId) {
      return () => {
        cancelled = true;
      };
    }

    if (taskMetaFromLists) {
      return () => {
        cancelled = true;
      };
    }

    void orvletSessionService
      // The active header only needs session meta/title, read lightly via the Orvlet Protocol.
      // Avoid restoring large task messages from a legacy snapshot back into the UI.
      .readSession({
        workspacePath,
        workspaceIdentity,
        sessionId: taskId,
        messageLimit: 1,
      })
      .then((snapshot) => {
        if (cancelled) {
          return;
        }
        setSnapshotMeta(orvletSessionSnapshotToTaskMeta(snapshot));
      })
      .catch(() => {
        if (cancelled) {
          return;
        }
        setSnapshotMeta(null);
      });

    return () => {
      cancelled = true;
    };
  }, [orvletSessionService, taskId, taskMetaFromLists, workspaceIdentity, workspacePath]);

  // The one-shot read above happens before a generated title exists. Follow the same sessions-index
  // summary the task list renders, so the header and the list always show the same stored title.
  const { orvletAgentService } = useServices();
  useEffect(() => {
    if (!taskId || taskMetaFromLists || !orvletAgentService) return;
    const scope: SessionsIndexScope = {
      workspaceKey: paneWorkspaceKey({ workspacePath, workspaceIdentity }),
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(preferredRemoteSessionId ? { endpointKey: preferredRemoteSessionId } : {}),
    };
    const store = acquireSessionsIndex(scope, orvletAgentService);
    const apply = () => {
      const summary = store.getSessions().find((candidate) => candidate.sessionId === taskId);
      if (!summary?.title) return;
      setSnapshotMeta((current) => {
        if (current && current.taskId !== taskId) return current;
        if (current?.title === summary.title) return current;
        const mapped = mapSessionSummaryToTaskMeta(summary, {
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(current ? { previous: current } : {}),
        });
        return current ? { ...current, title: mapped.title } : mapped;
      });
    };
    const unsubscribe = store.subscribe(apply);
    apply();
    return () => {
      unsubscribe();
      releaseSessionsIndex(scope, store);
    };
  }, [
    orvletAgentService,
    preferredRemoteSessionId,
    taskId,
    taskMetaFromLists,
    workspaceIdentity,
    workspacePath,
  ]);

  return snapshotMeta;
}
