/**
 * The Host's record of an agent's outstanding `interaction/requestPermission` and
 * `interaction/requestUserInput` reverse requests, keyed `${sessionKey}\u0000${requestId}`.
 * It only deduplicates the UI event when the agent re-announces the same request. The agent
 * answers through the v4 `resolveInteraction` command and abandons the reverse request without
 * telling the Host, so the Host forgets an entry when it forwards the answer, when the turn that
 * asked ends or is stopped, and when the session closes. Without this the entries were never
 * removed and the memory diagnostics counted every request ever asked.
 */
export function forgetPendingInteractionRequests(
  maps: ReadonlyArray<Map<string, unknown>>,
  sessionKey: string,
  requestId?: string,
): void {
  const prefix = `${sessionKey}\u0000`;
  for (const map of maps) {
    if (requestId !== undefined) {
      map.delete(`${prefix}${requestId}`);
      continue;
    }
    for (const key of [...map.keys()]) {
      if (key.startsWith(prefix)) map.delete(key);
    }
  }
}

/** Session events after which none of that session's reverse requests is still waiting. */
export const SESSION_EVENTS_ENDING_INTERACTIONS: ReadonlySet<string> = new Set([
  "turn.completed",
  "turn.failed",
  "session.closed",
]);

/** v4 command acks after which a `resolveInteraction` answer needs no further Host bookkeeping. */
export const SETTLED_RESOLVE_ACK_STATUSES: ReadonlySet<string> = new Set(["accepted", "duplicate", "noop", "stale"]);
