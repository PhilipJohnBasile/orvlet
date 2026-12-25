// Annotation-scope projection for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only reshapes the current task
// identity for task annotations; no pane state is written.
import { useMemo } from "react";

export interface SessionPaneAnnotationScopeInput {
  annotationTaskId: string | null;
  workspaceIdentity: string | undefined;
  workspacePath: string;
}

export function useSessionPaneAnnotationScope({
  annotationTaskId,
  workspaceIdentity,
  workspacePath,
}: SessionPaneAnnotationScopeInput) {
  const annotationScope = useMemo(
    () =>
      annotationTaskId
        ? {
            taskId: annotationTaskId,
            workspacePath,
            ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
          }
        : null,
    [annotationTaskId, workspaceIdentity, workspacePath],
  );
  return { annotationScope };
}
