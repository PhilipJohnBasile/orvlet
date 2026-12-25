type TaskNavigationWorkspaceResult =
  | { accepted: true; openedLocalTab: boolean }
  | { accepted: false; reason: "remote_attachment_missing" };

export function ensureTaskNavigationWorkspace(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  activateTabByPath: (workspacePath: string, options?: { workspaceIdentity?: string }) => boolean;
  addLocalWorkspaceTab: (workspacePath: string) => void;
}): TaskNavigationWorkspaceResult {
  const workspaceIdentity = params.workspaceIdentity?.trim();
  if (
    params.activateTabByPath(
      params.workspacePath,
      workspaceIdentity ? { workspaceIdentity } : undefined,
    )
  ) {
    return { accepted: true, openedLocalTab: false };
  }

  if (workspaceIdentity) {
    // remote workspace of identity Only expressing isolated identity, cannot be reconstructed according to this SSH/WSL/Docker
    // attachment. The current window does not match tab The time must fail-closed, Avoid creating unconnected fake distances tab.
    return { accepted: false, reason: "remote_attachment_missing" };
  }

  // Automations It is a cross-project list, running history belonging to the local workspace It may have been closed.
  // Just try activate After failure, it is closed Automations, The old session that ended up in the current item.
  params.addLocalWorkspaceTab(params.workspacePath);
  return { accepted: true, openedLocalTab: true };
}
