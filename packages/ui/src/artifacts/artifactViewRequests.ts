/**
 * Requests to show one view of a task's artifact (specs/artifacts.md, "Views and links", row 1867).
 * An `orvlet://shortcuts/open-artifact` link opens its task first (the verified task-link path), then
 * asks here; the window's artifact host opens the artifact tab on the anchor once the task is the
 * open one. The request only names ids; the host resolves the file from the task's artifact index.
 */
export const OPEN_ARTIFACT_VIEW_EVENT = "orvlet:open-artifact-view";
/** How long a request waits for its task to become the open one. */
export const ARTIFACT_VIEW_REQUEST_TTL_MS = 20_000;

export interface ArtifactViewRequest {
  taskId: string;
  /** `workspaceIdentity?.trim() || workspacePath` of the task. */
  workspace: string;
  artifactId: string;
  anchor?: string;
}

export function requestOpenArtifactView(request: ArtifactViewRequest): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_ARTIFACT_VIEW_EVENT, { detail: request }));
}

export function readArtifactViewRequest(event: Event): ArtifactViewRequest | null {
  const detail = (event as CustomEvent<Partial<ArtifactViewRequest> | null>).detail;
  if (!detail || typeof detail.taskId !== "string" || typeof detail.workspace !== "string" || typeof detail.artifactId !== "string") return null;
  return {
    taskId: detail.taskId,
    workspace: detail.workspace,
    artifactId: detail.artifactId,
    ...(typeof detail.anchor === "string" ? { anchor: detail.anchor } : {}),
  };
}

/** Whether the open task is the one the request names (same task id, same workspace key). */
export function artifactViewRequestMatches(
  request: ArtifactViewRequest,
  opener: { taskId?: string | null; workspacePath?: string; workspaceIdentity?: string },
): boolean {
  return (
    opener.taskId === request.taskId &&
    (opener.workspaceIdentity?.trim() || opener.workspacePath || "") === request.workspace
  );
}
