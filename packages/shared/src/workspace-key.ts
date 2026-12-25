/** A workspace's identity: its remote identity when set, otherwise its path (AGENTS.md, "Workspace identity"). */
export function resolveWorkspaceKey(params: {
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return params.workspaceIdentity?.trim() || params.workspacePath;
}
