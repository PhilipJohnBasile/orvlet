import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";

interface WorkspaceShellTargetTab {
  workspacePath: string;
  remoteSessionId?: string;
  workspaceIdentity?: string;
}

interface RootWorkspaceShellTarget {
  workspaceShellPath: string | null;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
}

function normalizeOptionalString(value?: string | null): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

export function resolveRootWorkspaceShellTarget({
  activeWorkspaceTab,
  activeWorkspacePath,
  activeWorkspaceIdentity,
  workspaceTabs,
}: {
  activeWorkspaceTab: WorkspaceShellTargetTab | null;
  activeWorkspacePath: string | null;
  activeWorkspaceIdentity: string | null;
  /** The current window workspace tab; used by Settings and other workspace tabs on activation to locate the covered background tab. */
  workspaceTabs: readonly WorkspaceShellTargetTab[];
}): RootWorkspaceShellTarget {
  if (activeWorkspaceTab) {
    return {
      workspaceShellPath: activeWorkspaceTab.workspacePath,
      workspaceIdentity: normalizeOptionalString(activeWorkspaceTab.workspaceIdentity),
      workspaceRemoteSessionId: normalizeOptionalString(activeWorkspaceTab.remoteSessionId),
    };
  }

  // The Settings tab covers the workspace when the active tab is not a workspace tab.
  // Falling back only workspacePath but not workspaceIdentity caused the SSH path to be mistaken for the base service.
  const workspaceIdentity = normalizeOptionalString(activeWorkspaceIdentity);
  // The fix still sets workspaceRemoteSessionId to undefined. The App's completion notification hook uses it.
  // For sessions-index registration, endpointKey defaults to the `__base__` key when absent, and another store is built for the same workspace.
  // Re-subscribe to the same topic; the CLI keeps only the latest subscription per connection/topic, and the side bar uses that subscription.
  // Replaced silently, and the expected result never arrives — the left-side task keeps spinning, and time stops the moment the setup page is opened.
  // The covered workspace tab is still in the tab list; look it up by workspaceKey here to ensure the shell target and tab activation stay completely consistent.
  const coveredWorkspaceTab =
    activeWorkspacePath === null
      ? undefined
      : workspaceTabs.find(
          (tab) =>
            buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity) ===
            buildTaskWorkspaceKey(activeWorkspacePath, workspaceIdentity),
        );

  return {
    workspaceShellPath: activeWorkspacePath,
    workspaceIdentity,
    workspaceRemoteSessionId: normalizeOptionalString(coveredWorkspaceTab?.remoteSessionId),
  };
}
