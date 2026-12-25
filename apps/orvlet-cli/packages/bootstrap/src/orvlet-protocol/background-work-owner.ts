import type { SessionId, SessionInfo } from "@orvlet/contracts";
import type { BackgroundBashOutputResult } from "@orvlet/shared";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

/** Just search the existing executor, never to view output recovery runtime. */
export async function readBackgroundBashOutputFromOwner(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  workId: string,
): Promise<BackgroundBashOutputResult> {
  const visited = new Set<string>();
  let current: string | undefined = sessionId;
  while (current && !visited.has(current)) {
    visited.add(current);
    const live = context.sessions.get(current);
    if (live) {
      // Cold recovery child record may be used new adapter, The old task remains in the ancestors; survival cannot be equal to holding a task.
      // Always the original sessionId The test is attributed, only the task continues when there is no existence, reading failure or lack of ability returns the original form.
      const result = await live.app.readBackgroundBashOutput(workId, sessionId);
      if (result.kind !== "unavailable") return result;
    }
    const stored: SessionInfo | null | undefined = await context.deps.sessionStore?.getSession(
      current as SessionId,
    );
    current = stored?.parentID ? String(stored.parentID) : undefined;
  }
  return { kind: "unavailable", workId };
}
