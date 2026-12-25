// Workspace key for SessionPane (extracted from
// SessionPane.tsx, row 3494). Pure: identity falls back
// to path; no pane state is written.
export interface WorkspaceKeyInput {
  workspaceIdentity: string | undefined;
  workspacePath: string;
}

export function resolveWorkspaceKey({ workspaceIdentity, workspacePath }: WorkspaceKeyInput) {
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  return { workspaceKey };
}
