// Recommended Prompt delayed reliable analysis requires knowing whether the user has edited during the Composer wait.
// revision exists only in the renderer, not in memory, the persistent draft, the protocol, or remote synchronization; workspace identity
// Use the same draft workspaceKey as Zustand, avoiding divergence between local routes and remote identity.
const revisionByWorkspaceKey = new Map<string, number>();

function getWorkspaceKey(workspacePath: string, workspaceIdentity?: string): string {
  return workspaceIdentity?.trim() || workspacePath;
}

export function getComposerDraftRevision(
  workspacePath: string,
  workspaceIdentity?: string,
): number {
  return revisionByWorkspaceKey.get(getWorkspaceKey(workspacePath, workspaceIdentity)) ?? 0;
}

export function advanceComposerDraftRevision(
  workspacePath: string,
  workspaceIdentity?: string,
): number {
  const workspaceKey = getWorkspaceKey(workspacePath, workspaceIdentity);
  const nextRevision = (revisionByWorkspaceKey.get(workspaceKey) ?? 0) + 1;
  revisionByWorkspaceKey.set(workspaceKey, nextRevision);
  return nextRevision;
}
