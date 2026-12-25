/**
 * Identity/isolation uses workspaceIdentity; legacy local calls return when there is no identity.
 * does not include remoteSessionId: it describes the connection instance and does not change the workspace identity.
 */
export function getWorkspaceKey(workspacePath: string, workspaceIdentity?: string | null): string {
  return workspaceIdentity?.trim() || workspacePath;
}
