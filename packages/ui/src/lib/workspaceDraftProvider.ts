import type { OrvletProvider } from "@orvlet/shared";
import type { WorkspaceOrvletUIState } from "@/store/orvletSessionStore.js";

interface ResolveWorkspaceSwitchDraftProviderOptions {
  currentSelectedProvider: OrvletProvider;
  targetWorkspacePath: string;
  targetWorkspaceIdentity?: string;
  workspaces: Record<string, WorkspaceOrvletUIState | undefined>;
}

export function resolveWorkspaceSwitchDraftProvider({
  currentSelectedProvider,
  targetWorkspacePath,
  targetWorkspaceIdentity,
  workspaces,
}: ResolveWorkspaceSwitchDraftProviderOptions): OrvletProvider {
  const workspaceKey = targetWorkspaceIdentity?.trim() || targetWorkspacePath;
  const targetWorkspaceState = workspaces[workspaceKey] ?? workspaces[targetWorkspacePath];

  // When a new draft is created in an empty workspace, it always uses the currently selected Agent from the source workspace.
  // When writing to the goal workspace, the Agent already used by the target project itself is overwritten.
  // Prefer the provider remembered by the goal workspace, not merely the state configured in the goal UI that is inherited by the current choice.
  return targetWorkspaceState?.selectedProvider ?? currentSelectedProvider;
}
