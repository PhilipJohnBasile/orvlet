// Background-tasks root session id for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only picks the root
// session id; no pane state is written.
export interface BackgroundTasksRootSessionIdInput {
  rootSessionId: string | null | undefined;
  sessionId: string | null;
}

export function resolveBackgroundTasksRootSessionId({ rootSessionId, sessionId }: BackgroundTasksRootSessionIdInput) {
  const backgroundTasksRootSessionId = rootSessionId ?? sessionId;
  return { backgroundTasksRootSessionId };
}
