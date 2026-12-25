// Workspace file-rewind enablement for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks read-only
// and the allow flag; no pane state is written.
export interface WorkspaceFileRewindEnabledInput {
  readOnly: boolean;
  allowWorkspaceFileRewind: boolean;
}

export function resolveWorkspaceFileRewindEnabled({ readOnly, allowWorkspaceFileRewind }: WorkspaceFileRewindEnabledInput) {
  const workspaceFileRewindEnabled = !readOnly || allowWorkspaceFileRewind;
  return { workspaceFileRewindEnabled };
}
