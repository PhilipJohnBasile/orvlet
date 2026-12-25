// Connection-status projections for SessionPane (extracted from
// SessionPane.tsx, row 3494). Pure: only reshapes subscription
// state and the queue-edit operation; no pane state is written.
export interface ConnectionStatusProjectionsInput {
  sessionId: string | null;
  state: { status: string };
  snapshot: unknown;
  queueEditOperation: { queueItemId: string; sessionId: string; workspaceKey: string } | null;
  workspaceKey: string;
}

export function resolveConnectionStatusProjections({
  sessionId,
  state,
  snapshot,
  queueEditOperation,
  workspaceKey,
}: ConnectionStatusProjectionsInput) {
  const connecting = sessionId !== null && (state.status === "connecting" || snapshot === null);
  const queueEditActiveForCurrentComposer =
    queueEditOperation?.sessionId === sessionId && queueEditOperation.workspaceKey === workspaceKey;
  return { connecting, queueEditActiveForCurrentComposer };
}
