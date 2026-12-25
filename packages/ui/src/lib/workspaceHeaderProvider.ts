import type { OrvletProvider } from "@orvlet/shared";

export function resolveWorkspaceHeaderProvider(
  activeTaskProvider: OrvletProvider | null,
  selectedProvider: OrvletProvider,
): OrvletProvider {
  // When the current task is opened, the Header should show the task's own provider;
  // Otherwise the provider whose only job is to switch to a new task would show the wrong workspace, mismatching the current session context.
  return activeTaskProvider ?? selectedProvider;
}
