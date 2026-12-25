// Effective session id for SessionPane (extracted from
// SessionPane.tsx, row 3494). Pure: only falls back to the
// prewarm session id; no pane state is written.
export interface EffectiveSessionIdInput {
  sessionId: string | null;
  prewarmSessionId: string | null;
}

export function resolveEffectiveSessionId({ sessionId, prewarmSessionId }: EffectiveSessionIdInput) {
  const effectiveSessionId = sessionId ?? prewarmSessionId;
  return { effectiveSessionId };
}
