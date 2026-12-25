import type { WorkspaceSidePaneState } from "@/lib/workspaceSidePane.js";
import type { ArtifactSidePaneTab, OpenArtifactRequest } from "./artifactSidePaneTab.js";

/** `workspaceIdentity?.trim() || workspacePath`: a remote workspace is keyed by its identity. */
export function resolveArtifactWorkspaceKey(request: {
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return request.workspaceIdentity?.trim() || request.workspacePath;
}

export function createArtifactSidePaneTab(
  request: OpenArtifactRequest,
  now: () => number = Date.now,
): ArtifactSidePaneTab {
  const workspaceKey = resolveArtifactWorkspaceKey(request);
  const target = request.target;
  const subject =
    target.kind === "file"
      ? ["file", target.path]
      : target.kind === "doc"
        ? ["doc", target.path]
      : target.kind === "review-comments"
        ? ["review-comments"]
        : target.kind === "element-feedback"
          ? ["element-feedback", target.path]
        : target.kind === "code-search"
          ? ["code-search", target.query]
          : target.kind === "design-canvas"
            ? ["design-canvas"]
            : target.kind === "visual-reply"
              ? ["visual-reply", target.toolCallId]
            : target.kind === "plugin-surface"
              ? ["plugin-surface", target.pluginId, target.surfaceKind, target.surfaceId, target.toolCallId ?? ""]
          : ["mcp-app", target.serverName, target.resourceUri, target.toolCallId];
  return {
    id: ["artifact", workspaceKey, request.taskId, ...subject].map(encodeURIComponent).join(":"),
    type: "artifact",
    ownerTaskId: request.taskId,
    openedAt: now(),
    workspaceKey,
    workspacePath: request.workspacePath,
    ...(request.workspaceIdentity?.trim() ? { workspaceIdentity: request.workspaceIdentity } : {}),
    ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
    taskId: request.taskId,
    target: request.target,
  };
}

/** Opens the artifact's tab, or focuses the existing tab for the same file or app. */
export function openArtifactSidePane(
  current: WorkspaceSidePaneState | null,
  request: OpenArtifactRequest,
  now: () => number = Date.now,
): WorkspaceSidePaneState {
  const tab = createArtifactSidePaneTab(request, now);
  if (!current) return { tabs: [tab], activeTabId: tab.id };
  const index = current.tabs.findIndex((existing) => existing.id === tab.id);
  if (index < 0) return { ...current, tabs: [...current.tabs, tab], activeTabId: tab.id };
  const tabs = [...current.tabs];
  const existing = tabs[index] as ArtifactSidePaneTab;
  tabs[index] = { ...tab, openedAt: existing.openedAt ?? tab.openedAt };
  return { ...current, tabs, activeTabId: tab.id };
}
