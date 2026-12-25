// Test-target projection for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only derives the workspace
// target for the test explorer; no pane state is written.
import { useMemo } from "react";

export interface SessionPaneTestTargetInput {
  workspacePath: string;
  workspaceIdentity: string | null | undefined;
}

export function useSessionPaneTestTarget({
  workspacePath,
  workspaceIdentity,
}: SessionPaneTestTargetInput) {
  const testTarget = useMemo(
    () => ({ workspacePath, workspaceIdentity: workspaceIdentity ?? null }),
    [workspaceIdentity, workspacePath],
  );
  return { testTarget };
}
