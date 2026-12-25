import { useEffect, useMemo } from "react";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useLocalWorkspaceScopes } from "@/hooks/useLocalWorkspaceScopes.js";
import { logger } from "@/logger.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import { useTaskCollectionStore } from "@/store/taskCollectionStore.js";
import { useTaskListMembershipVersion } from "@/v4/taskListMembershipVersion.js";

/**
 * Keeps the read-only collection projection (chips and Move menus) current for the open local projects.
 * It refetches whenever the task-list membership version changes, which every collection mutation bumps.
 */
export function useTaskCollectionsSync({ workspaceTabs }: { workspaceTabs: WorkspaceTabState[] }) {
  const services = useBaseWorkspaceServices();
  const localWorkspaceTabs = useLocalWorkspaceScopes({ workspaceTabs });
  const membershipVersion = useTaskListMembershipVersion();
  const scopeSignature = JSON.stringify(
    localWorkspaceTabs.map((tab) => [tab.workspacePath, tab.workspaceIdentity ?? null]),
  );
  const scopes = useMemo(
    () =>
      (JSON.parse(scopeSignature) as Array<[string, string | null]>).map(
        ([workspacePath, workspaceIdentity]) => ({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        }),
      ),
    [scopeSignature],
  );

  useEffect(() => {
    let cancelled = false;
    void services.orvletTaskService
      .listGroupedTaskViewStructure({ workspaceScopes: scopes })
      .then((structure) => {
        if (!cancelled) {
          useTaskCollectionStore.getState().replaceFromStructure(structure);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          logger.warn("[useTaskCollectionsSync] could not load collections", error);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [membershipVersion, scopes, services.orvletTaskService]);
}
