// hasSnapshot projection for SessionPane (extracted from
// SessionPane.tsx, row 3494). Pure: only checks snapshot
// presence; no pane state is written.
export interface HasSnapshotInput {
  snapshot: unknown;
}

export function resolveHasSnapshot({ snapshot }: HasSnapshotInput) {
  const hasSnapshot = snapshot !== null;
  return { hasSnapshot };
}
