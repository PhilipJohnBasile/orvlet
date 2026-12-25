import { useEffect, useRef } from "react";
import { mcpBridgeError } from "@orvlet/shared";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { requestOpenArtifactView } from "@/artifacts/artifactViewRequests.js";
import { openVerifiedTaskLink, type TaskLinkOpenOutcome } from "./taskLinkOpening.js";

/** Scoped navigation reads saved metadata through the existing workspace service, without agent startup. */
export function McpBridgeTaskOpen({
  project,
  taskId,
  artifact,
  expiresAt,
  respond,
}: {
  project: AgentManagerProjectInput;
  taskId: string;
  /** Row 1867: the artifact (and view) to show once the task is open. */
  artifact?: { artifactId: string; anchor?: string };
  expiresAt?: number;
  respond(outcome: TaskLinkOpenOutcome): void;
}) {
  const resolution = useWorkspaceServicesResolution(
    project.workspacePath,
    project.endpointKey,
    project.workspaceIdentity,
  );
  const tabs = useTabStoreApi();
  const latest = useRef({ resolution, respond });
  latest.current = { resolution, respond };
  // A request's key owns one admission. Reconnection may invalidate it, never restart its read.
  const initial = useRef({ project, taskId, expiresAt, artifact });
  useEffect(() => {
    let disposed = false;
    let settled = false;
    const { project, taskId, expiresAt, artifact } = initial.current;
    const admitted = latest.current.resolution;
    const base = useRemoteWorkspaceSessionStore.getState().baseServices;
    const key = project.workspaceIdentity?.trim() || project.workspacePath;
    const deadline = Math.min(expiresAt ?? Infinity, Date.now() + 15_000);
    const finish = (outcome: TaskLinkOpenOutcome) => {
      if (disposed || settled) return;
      settled = true;
      if (outcome.ok && artifact) {
        requestOpenArtifactView({
          taskId,
          workspace: key,
          artifactId: artifact.artifactId,
          ...(artifact.anchor ? { anchor: artifact.anchor } : {}),
        });
      }
      latest.current.respond(outcome);
    };
    const isCurrent = () => {
      if (disposed || settled || Date.now() >= deadline || !admitted.rpcReady) return false;
      if (
        !tabs
          .getState()
          .tabs.some(
            (tab) =>
              isWorkspaceTab(tab) &&
              (tab.workspaceIdentity?.trim() || tab.workspacePath) === key &&
              tab.workspacePath === project.workspacePath,
          )
      )
        return false;
      const state = useRemoteWorkspaceSessionStore.getState();
      if (admitted.isRemoteTarget) {
        return Boolean(
          admitted.remoteSessionId &&
          state.sessionsById[admitted.remoteSessionId]?.services === admitted.services &&
          (!project.workspaceIdentity ||
            state.sessionIdByWorkspaceIdentity[key] === admitted.remoteSessionId),
        );
      }
      return (
        state.baseServices === base && latest.current.resolution.services === admitted.services
      );
    };
    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          error: mcpBridgeError(
            "unavailable",
            "Orvlet could not open the task before the link expired.",
          ),
        }),
      Math.max(0, deadline - Date.now()),
    );
    const invalidate = () => {
      if (!isCurrent())
        finish({
          ok: false,
          error: mcpBridgeError(
            "unavailable",
            "This task's workspace connection changed. Open or connect it and try again.",
          ),
        });
    };
    const unsubscribeTabs = tabs.subscribe(invalidate);
    const unsubscribeConnections = useRemoteWorkspaceSessionStore.subscribe(invalidate);
    void openVerifiedTaskLink(
      {
        taskId,
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
      },
      {
        read: (target) => admitted.services.orvletTaskService.getTaskMeta(target),
        isCurrent,
        open: requestOpenTaskForApproval,
      },
    ).then(finish);
    return () => {
      disposed = true;
      clearTimeout(timer);
      unsubscribeTabs();
      unsubscribeConnections();
    };
  }, [tabs]);
  return null;
}
