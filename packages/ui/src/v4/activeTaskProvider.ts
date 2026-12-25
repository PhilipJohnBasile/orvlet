import type { OrvletProvider } from "@orvlet/shared";
import { selectWorkspaceOrvletState, useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { WorkspaceOrvletUIState } from "@/store/orvletSessionStoreTypes.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";

function resolveChatViewActiveTaskProvider(
  taskId: string | null,
  workspaceState: Pick<
    WorkspaceOrvletUIState,
    "selectedProvider" | "taskListCache" | "optimisticTaskListByTaskId"
  >,
): OrvletProvider {
  if (!taskId) {
    return workspaceState.selectedProvider;
  }

  // Wraps the $/skills list and returns the workspace's currently selected provider before the panel appears.
  // When the user switches to a history task, a fork task, or a task provider and the workspace value is briefly incompatible,
  // When the panel switches to another agent, skills injected before sending available_skills will still run.
  // Read the current priority task's own provider; "the task I'm looking at right now" is the only true value.
  // After another exchange's agent succeeds, taskListCache's old provider may be updated late.
  // optimistic meta is the latest just-confirmed result, so optimistic must be consumed first and the symbols will change immediately.
  return (
    workspaceState.optimisticTaskListByTaskId[taskId]?.provider ??
    workspaceState.taskListCache?.find((task) => task.taskId === taskId)?.provider ??
    workspaceState.selectedProvider
  );
}

export function useChatViewActiveTaskProvider(
  taskId: string | null,
  workspacePath: string,
  workspaceIdentity?: string,
) {
  const activeTabWorkspaceIdentity = useTabStore((state) => {
    if (!state.activeTabId) {
      return undefined;
    }

    const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId);
    if (!activeTab || !isWorkspaceTab(activeTab) || activeTab.workspacePath !== workspacePath) {
      return undefined;
    }

    return activeTab.workspaceIdentity;
  });
  const resolvedWorkspaceIdentity = workspaceIdentity ?? activeTabWorkspaceIdentity;

  return useOrvletSessionStore((state) => {
    const workspaceState = selectWorkspaceOrvletState(
      state,
      workspacePath,
      resolvedWorkspaceIdentity,
    );

    return resolveChatViewActiveTaskProvider(taskId, workspaceState);
  });
}
