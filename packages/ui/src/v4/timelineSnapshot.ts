// Timeline snapshot projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only gates the
// snapshot on draft/lease/session match; no pane state is
// written.
export interface TimelineSnapshotInput<TSnapshot> {
  isDraft: boolean;
  lease: unknown;
  sessionLeaseReady: boolean;
  snapshot: TSnapshot | null | undefined;
  sessionId: string | null;
}

export function resolveTimelineSnapshot<TSnapshot extends { sessionId?: string | null }>({
  isDraft,
  lease,
  sessionLeaseReady,
  snapshot,
  sessionId,
}: TimelineSnapshotInput<TSnapshot>) {
  const timelineSnapshot =
    !isDraft && (lease === null || sessionLeaseReady) && snapshot?.sessionId === sessionId
      ? snapshot
      : null;
  return { timelineSnapshot };
}
