import type { BrowserUseSidePaneTab, WorkspaceSidePaneTab } from "@/lib/workspaceSidePane.js";

/** Stable task identity shared by the selected task, its workspace, and its agent browser tab. */
export interface AgentComputerScope {
  sessionId: string | null;
  workspaceKey: string;
  remoteSessionId?: string | null;
}

/** Identity carried by a Main-owned, in-memory Computer Use preview event. */
export interface AgentComputerPreviewScope {
  sessionId?: string | null;
  workspaceKey?: string | null;
}

function sameRemoteSession(left?: string | null, right?: string | null): boolean {
  return (left ?? null) === (right ?? null);
}

/** Computer Use preview is local-only and must match both task and workspace. */
export function matchesAgentComputerPreview(
  preview: AgentComputerPreviewScope,
  scope: AgentComputerScope,
): boolean {
  return (
    Boolean(scope.sessionId) &&
    !scope.remoteSessionId &&
    preview.sessionId === scope.sessionId &&
    Boolean(scope.workspaceKey) &&
    preview.workspaceKey === scope.workspaceKey
  );
}

/** Return only the Browser Use tab owned by this exact task/workspace/remote session. */
export function findAgentComputerBrowserTab(
  tabs: readonly WorkspaceSidePaneTab[],
  scope: AgentComputerScope,
): BrowserUseSidePaneTab | null {
  if (!scope.sessionId || !scope.workspaceKey) return null;
  return (
    tabs.find(
      (tab): tab is BrowserUseSidePaneTab =>
        tab.type === "browser-use" &&
        tab.sessionId === scope.sessionId &&
        tab.workspaceKey === scope.workspaceKey &&
        sameRemoteSession(tab.remoteSessionId, scope.remoteSessionId),
    ) ?? null
  );
}
