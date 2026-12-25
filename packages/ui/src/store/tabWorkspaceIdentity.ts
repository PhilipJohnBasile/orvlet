interface WorkspaceTabIdentityLike {
  workspacePath: string;
  remoteSessionId?: string;
  workspaceIdentity?: string;
}

interface WorkspaceTabMatchOptions {
  remoteSessionId?: string;
  workspaceIdentity?: string;
}

function hasRemoteTabIdentity(tab: WorkspaceTabIdentityLike): boolean {
  return Boolean(tab.workspaceIdentity || tab.remoteSessionId);
}

function isLocalWorkspaceTab(tab: WorkspaceTabIdentityLike): boolean {
  return !hasRemoteTabIdentity(tab);
}

export function isSameWorkspaceTab(
  tab: WorkspaceTabIdentityLike,
  workspacePath: string,
  options?: WorkspaceTabMatchOptions,
): boolean {
  if (tab.workspacePath !== workspacePath) {
    return false;
  }

  if (options?.workspaceIdentity) {
    return tab.workspaceIdentity === options.workspaceIdentity;
  }

  if (options?.remoteSessionId) {
    return tab.remoteSessionId === options.remoteSessionId;
  }

  return isLocalWorkspaceTab(tab);
}

/**
 * The tab for a request that names only a path: the local tab at that path when there is one,
 * otherwise the first tab there. A path alone is not a remote identity, so a local project never
 * adopts the identity of a remote workspace whose folder has the same path.
 */
export function findWorkspaceTabForPath<T extends WorkspaceTabIdentityLike>(
  tabs: readonly T[],
  workspacePath: string,
): T | undefined {
  const atPath = tabs.filter((tab) => tab.workspacePath === workspacePath);
  return atPath.find(isLocalWorkspaceTab) ?? atPath[0];
}
