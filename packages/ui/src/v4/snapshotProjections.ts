// Snapshot identity projections for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only unwraps
// snapshot fields; no pane state is written.
export interface SnapshotProjectionsInput {
  snapshot: { sessionId?: string | null; config: { followupMode?: string | null }; revision?: number | null } | null | undefined;
}

export function resolveSnapshotProjections({ snapshot }: SnapshotProjectionsInput) {
  const snapshotSessionId = snapshot?.sessionId ?? null;
  const snapshotFollowupMode = snapshot?.config.followupMode ?? null;
  const snapshotRevision = snapshot?.revision ?? null;
  return { snapshotSessionId, snapshotFollowupMode, snapshotRevision };
}
