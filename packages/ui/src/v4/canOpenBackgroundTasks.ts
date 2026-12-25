// canOpenBackgroundTasks projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks the opener
// and root session id; no pane state is written.
export interface CanOpenBackgroundTasksInput {
  onOpenBackgroundBash: unknown;
  backgroundTasksRootSessionId: string | null | undefined;
}

export function resolveCanOpenBackgroundTasks({ onOpenBackgroundBash, backgroundTasksRootSessionId }: CanOpenBackgroundTasksInput) {
  const canOpenBackgroundTasks = Boolean(onOpenBackgroundBash && backgroundTasksRootSessionId);
  return { canOpenBackgroundTasks };
}
