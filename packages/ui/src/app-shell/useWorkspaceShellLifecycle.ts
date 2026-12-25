import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { IServiceAccessor } from "@orvlet/services";
import type { TaskChatMessage as TestChatMessage } from "@/lib/taskChatMessageTypes.js";
import type { BrowserNavigationRequest } from "@/hooks/useAppPanels.js";
import { logger } from "@/logger.js";
import {
  getWorkspaceDisplayedTaskState,
  getWorkspaceInitState,
  useOrvletSessionStore,
} from "@/store/orvletSessionStore.js";

export function useWorkspaceShellLifecycle({
  workspaceAbsPath,
  workspaceIdentity,
  services,
  setBrowserNavigationRequest,
  setTestMessages,
}: {
  workspaceAbsPath: string;
  workspaceIdentity?: string;
  services: IServiceAccessor;
  setBrowserNavigationRequest: Dispatch<SetStateAction<BrowserNavigationRequest | null>>;
  setTestMessages: Dispatch<SetStateAction<TestChatMessage[] | null>>;
}) {
  const previousWorkspaceAbsPathRef = useRef(workspaceAbsPath);

  useEffect(() => {
    if (previousWorkspaceAbsPathRef.current === workspaceAbsPath) {
      return;
    }

    previousWorkspaceAbsPathRef.current = workspaceAbsPath;

    // Root depends on the key before workspacePath changes to "cut the workspace and rebuild the whole App",
    // So, although the position is cleared manually, it will also unmount the sidebar / TaskList together, leading to a whole series of flashes when switching tasks.
    // Now it is changed to keep the same App instance, only apparently clearing the state strongly connected to the old workspace,
    // Avoid carrying preview or test code from the previous item over to a new item.
    // The side pane now restores memory from workspaceIdentity/workspacePath.
    // Do not clean up Git/source or tabs based on workspacePath changes here; otherwise, switching back to a workspace will overwrite the cache.
    setBrowserNavigationRequest(null);
    setTestMessages(null);
  }, [setBrowserNavigationRequest, setTestMessages, workspaceAbsPath]);

  useEffect(() => {
    return () => {
      const currentWorkspaceState = useOrvletSessionStore
        .getState()
        .getWorkspaceState(workspaceAbsPath);
      const displayedTaskState = getWorkspaceDisplayedTaskState(currentWorkspaceState);
      if (
        currentWorkspaceState.activeTaskId ||
        displayedTaskState.taskStatus === "creating" ||
        displayedTaskState.taskStatus === "streaming"
      ) {
        return;
      }

      // The preheating session is not a workspace task; it is also often an Orvlet Agent process.
      // If switching tabs does not clean up such `preheated but not actually used` sessions, then after switching back and forth between workspaces many times,
      // there will be many idle processes left in the background. Here, leaving the current workspace triggers a one-time best-effort cleanup.
      // Moreover, the workspace initialization state must be synchronized back to idle; otherwise, the next time the page is opened it may still see
      // the ready/failed state left over from last time. The single Orvlet Agent no longer performs provider lifecycle cleanup here.
      const workspaceInitState = getWorkspaceInitState(currentWorkspaceState);
      if (workspaceInitState.status === "idle") {
        return;
      }

      const provider = currentWorkspaceState.selectedProvider;
      logger.info(
        `[App] fallback workspace Preheat state workspace=${workspaceAbsPath} provider=${provider}`,
      );
      useOrvletSessionStore
        .getState()
        .setWorkspaceInitAttempts(workspaceAbsPath, 0, workspaceIdentity);
      useOrvletSessionStore
        .getState()
        .setWorkspaceInitState(workspaceAbsPath, "idle", null, workspaceIdentity);

      void services.orvletTaskService
        .releaseWorkspacePreparation({
          workspacePath: workspaceAbsPath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          provider,
        })
        .catch((error: unknown) => {
          logger.error(
            `[App] Released workspace Preheat failure workspace=${workspaceAbsPath} provider=${provider}:`,
            error,
          );
        });
    };
  }, [services.orvletTaskService, workspaceIdentity, workspaceAbsPath]);
}
