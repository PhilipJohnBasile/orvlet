import { useMemo } from "react";
import type { WorkspacePurpose } from "@orvlet/shared";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab, type WorkspaceTabState } from "@/store/tabStore.js";
import { useLocalWorkspaceScopes } from "@/hooks/useLocalWorkspaceScopes.js";

interface AutomationProjectOption {
  workspacePath: string;
  label: string;
  workspacePurpose?: WorkspacePurpose;
}

export function isRemoteAutomationWorkspace(tab: WorkspaceTabState | undefined): boolean {
  return Boolean(tab?.remoteSessionId || tab?.remoteTarget || tab?.workspaceIdentity);
}

interface AutomationProjectOptionsConfig {
  includeConversationWorkspace?: boolean;
}

function resolveAutomationProjectOptions(
  workspaceTabs: WorkspaceTabState[],
  config: AutomationProjectOptionsConfig = {},
): AutomationProjectOption[] {
  const result: AutomationProjectOption[] = [];
  let conversationWorkspaceIncluded = false;

  for (const tab of workspaceTabs) {
    if (tab.availability === "unavailable-local-directory") continue;

    if (tab.workspacePurpose === "conversation") {
      if (!config.includeConversationWorkspace || conversationWorkspaceIncluded) {
        continue;
      }
      // History settings may retain multiple conversation backing paths; they all represent the same thing.
      // "No project session" logical objective. Keep the purpose independent of the default document identifier, so the menu can be reused.
      // Fixed documents and icons on the session side "do not work in the project" while still linking only one canonical cwd.
      conversationWorkspaceIncluded = true;
      result.push({
        workspacePath: tab.workspacePath,
        label: "default",
        workspacePurpose: "conversation",
      });
      continue;
    }

    result.push({
      workspacePath: tab.workspacePath,
      label: tab.label || workspaceBasename(tab.workspacePath),
    });
  }

  return result;
}

/**
 * Auto-create read-only local access for workspaces already open in the current window and still available.
 * Timed tasks can explicitly add a "no project session" logical objective; idle tasks remain restricted to real items.
 *
 * Candidates are limited to available local workspace tabs, excluding the recent and remote projects tabs,
 * to avoid the remote identity being delivered to the local host, or letting the time-free task inherit the remote workspace.
 * The two types of tasks share the same entry filter rules, keeping the project isolation semantics consistent.
 */
export function useAutomationProjectOptions(
  config: AutomationProjectOptionsConfig = {},
): AutomationProjectOption[] {
  const tabs = useTabStore((state) => state.tabs);
  const workspaceTabs = useMemo(() => tabs.filter(isWorkspaceTab), [tabs]);
  const localWorkspaceTabs = useLocalWorkspaceScopes({ workspaceTabs });
  const includeConversationWorkspace = config.includeConversationWorkspace === true;

  return useMemo(
    () =>
      resolveAutomationProjectOptions(localWorkspaceTabs, {
        includeConversationWorkspace,
      }),
    [includeConversationWorkspace, localWorkspaceTabs],
  );
}

function workspaceBasename(path: string): string {
  return path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? path;
}
