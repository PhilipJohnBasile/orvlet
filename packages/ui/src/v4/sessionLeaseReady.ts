// Session-lease ready flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only compares
// lease and session ids; no pane state is written.
export interface SessionLeaseReadyInput {
  lease: { sessionId?: string | null } | null | undefined;
  sessionId: string | null;
}

export function resolveSessionLeaseReady({ lease, sessionId }: SessionLeaseReadyInput) {
  const sessionLeaseReady = lease?.sessionId === sessionId;
  return { sessionLeaseReady };
}
