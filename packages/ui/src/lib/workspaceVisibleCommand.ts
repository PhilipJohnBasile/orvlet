export function runWorkspaceVisibleCommand({
  isWorkspaceVisible,
  onReturnToWorkspace,
  run,
}: {
  isWorkspaceVisible: boolean;
  onReturnToWorkspace?: () => void;
  run: () => void;
}) {
  if (!isWorkspaceVisible) {
    // The page is covered workspace, The bottom App It will still respond quickpick/The quick key.
    // If you perform the side bar, terminal, file search, etc workspace Command, the state will change in the lower layer of the covered, and the user looks like the command does not enter into force.
    // This is to cut back workspace and then execute the command so that the user can see the result of the command immediately.
    onReturnToWorkspace?.();
  }

  run();
}
