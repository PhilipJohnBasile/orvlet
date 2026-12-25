// Active queue-edit id for SessionPane (extracted from
// SessionPane.tsx, row 3494). Pure: only reads the queue
// editor session; no pane state is written.
export interface ActiveQueueEditInput {
  queueEditor: {
    editSession?: { target: { kind: string; queueItemId?: string } } | null;
  };
}

export function resolveActiveQueueEdit({ queueEditor }: ActiveQueueEditInput) {
  const activeQueueEdit = queueEditor.editSession?.target.kind === "queueItem"
    ? queueEditor.editSession.target.queueItemId : null;
  return { activeQueueEdit };
}
