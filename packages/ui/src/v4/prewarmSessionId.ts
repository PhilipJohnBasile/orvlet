// Prewarm session id for SessionPane (extracted from
// SessionPane.tsx, row 3494). Pure: only reads the prewarm
// binding; no pane state is written.
export interface PrewarmSessionIdInput {
  prewarmBinding: { sessionId?: string | null } | null | undefined;
}

export function resolvePrewarmSessionId({ prewarmBinding }: PrewarmSessionIdInput) {
  const prewarmSessionId = prewarmBinding?.sessionId ?? null;
  return { prewarmSessionId };
}
