import { useEffect, useRef } from "react";
import { addOpenTaskForApprovalListener, requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import { findWorkspaceTabForOpenRequest, type TabStore } from "@/store/tabStore.js";

/**
 * An open-task request (Settings > Bot > Activity Open, a notification, the waiting-approvals
 * indicator) must show the task. When it comes while the Settings layer covers the workspace,
 * leave Settings to the requested task's own workspace tab, found by workspace identity and
 * remote session, not to the previously active one: going back to the previous workspace would
 * undo the shell's selection of a task in another project. Without a matching tab, fall back to
 * the previous workspace (specs/dots.md, Activity). The workspace shell selects the task itself.
 */
export function useOpenTaskFromSettingsRoute(input: {
  isSettingsActive: boolean;
  tabStore: TabStore;
  backToPreviousWorkspace: () => void;
}) {
  const inputRef = useRef(input);
  inputRef.current = input;
  useEffect(
    () =>
      addOpenTaskForApprovalListener((request) => {
        const { isSettingsActive, tabStore, backToPreviousWorkspace } = inputRef.current;
        if (!isSettingsActive) return;
        const tab = findWorkspaceTabForOpenRequest(tabStore.getState(), request);
        if (tab) {
          tabStore.getState().activateTab(tab.id);
          return;
        }
        if (request.openWorkspaceIfMissing && !request.remoteSessionId) {
          // A local workspace without a tab (the bot's research folder): open its tab, then ask the
          // shell again so it selects the task in the now-active workspace.
          const tabId = tabStore.getState().ensureWorkspaceTab(
            request.workspacePath,
            request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : undefined,
          );
          tabStore.getState().activateTab(tabId);
          const { openWorkspaceIfMissing: _once, ...again } = request;
          setTimeout(() => requestOpenTaskForApproval(again), 0);
          return;
        }
        backToPreviousWorkspace();
      }),
    [],
  );
}
