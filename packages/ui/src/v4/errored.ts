// Errored flag for SessionPane (extracted from
// SessionPane.tsx, row 3494). Pure: only checks session
// and status; no pane state is written.
export interface ErroredInput {
  sessionId: string | null;
  state: { status: string };
}

export function resolveErrored({ sessionId, state }: ErroredInput) {
  const errored = sessionId !== null && state.status === "error";
  return { errored };
}
