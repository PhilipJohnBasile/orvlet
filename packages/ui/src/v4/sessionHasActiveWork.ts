// Session has active work flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks
// the snapshot control active works; no pane state is written.
export interface SessionHasActiveWorkInput {
  snapshot: { control: { activeWorks: readonly unknown[] } } | null | undefined;
}

export function resolveSessionHasActiveWork({ snapshot }: SessionHasActiveWorkInput) {
  const sessionHasActiveWork = (snapshot?.control.activeWorks.length ?? 0) > 0;
  return { sessionHasActiveWork };
}
