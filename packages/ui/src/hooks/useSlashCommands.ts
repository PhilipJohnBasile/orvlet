/**
 * Convenience hook for Orvlet Agent Slash Commands.
 *
 * Returns the list of slash commands available to the Agent in the current workspace.
 */
import { useOrvletSessionStore, selectWorkspaceOrvletState } from "../store/orvletSessionStore.js";

export function useSlashCommands(workspacePath: string, workspaceIdentity?: string) {
  return useOrvletSessionStore(
    (state) => selectWorkspaceOrvletState(state, workspacePath, workspaceIdentity).slashCommands,
  );
}
