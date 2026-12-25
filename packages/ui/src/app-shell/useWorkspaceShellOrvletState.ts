import { useShallow } from "zustand/react/shallow";
import {
  getWorkspaceDisplayedTaskState,
  selectWorkspaceOrvletState,
  useOrvletSessionStore,
  type WorkspaceOrvletUIState,
} from "@/store/orvletSessionStore.js";
import { resolveWorkspaceModelConfigSyncScope } from "@/lib/modelConfigSync.js";
import { hasBusyTaskInWorkspaceProvider } from "@/lib/workspaceBusyTaskLock.js";

type WorkspaceShellOrvletState = Pick<
  WorkspaceOrvletUIState,
  | "activeTaskId"
  | "draftFocusVersion"
  | "modelSwitchPending"
  | "modelSwitchStage"
  | "selectedProvider"
  | "selectedSupplierKey"
  | "configOptions"
  | "optimisticTaskListByTaskId"
  | "workspaceInit"
> &
  ReturnType<typeof getWorkspaceDisplayedTaskState>;

export function useWorkspaceShellOrvletState(workspaceAbsPath: string, workspaceIdentity?: string) {
  // App subscribe to the entire value directly before workspaceOrvletState, streaming each of chunk will change taskMessagesByTaskId.
  // This will put the side bar, Header, Git derived logic together to draw into synchronized weight rendering, performance trace The line long task This is how they are grown.
  // Here you put the fields that are really dependent on the outskirts into a low comparison selector, avoiding the news flow shocking no matter UI.
  const workspaceShellOrvletState = useOrvletSessionStore(
    useShallow((state): WorkspaceShellOrvletState => {
      const workspaceState = selectWorkspaceOrvletState(state, workspaceAbsPath, workspaceIdentity);
      const displayedTaskState = getWorkspaceDisplayedTaskState(workspaceState);
      return {
        activeTaskId: workspaceState.activeTaskId,
        draftFocusVersion: workspaceState.draftFocusVersion,
        modelSwitchPending: workspaceState.modelSwitchPending,
        modelSwitchStage: workspaceState.modelSwitchStage,
        selectedProvider: workspaceState.selectedProvider,
        selectedSupplierKey: workspaceState.selectedSupplierKey,
        configOptions: workspaceState.configOptions,
        optimisticTaskListByTaskId: workspaceState.optimisticTaskListByTaskId,
        workspaceInit: workspaceState.workspaceInit,
        taskStatus: displayedTaskState.taskStatus,
        taskError: displayedTaskState.taskError,
      };
    }),
  );

  const reloadSessionDisabled = useOrvletSessionStore((state) => {
    const workspaceState = selectWorkspaceOrvletState(state, workspaceAbsPath, workspaceIdentity);
    const actionScope = resolveWorkspaceModelConfigSyncScope(workspaceState);
    return hasBusyTaskInWorkspaceProvider(
      actionScope.provider,
      workspaceState.taskRuntimeByTaskId,
      workspaceState.optimisticTaskListByTaskId,
      workspaceState.taskListCache,
      workspaceState.activeTaskId,
    );
  });

  return { workspaceShellOrvletState, reloadSessionDisabled };
}
