// Interrupted turns at shutdown (specs/interrupted-turns.md, "Quit and crash"). When the agent stops
// because its input ended (the app quit, Main or the Host died), a turn still running is aborted like
// a system stop and would be stored as cancelled, which reads as a user Stop. Before that abort, an
// `ended` marker is written for each running turn, so the next process shows it Interrupted with
// Resume. An explicit user Stop never passes through here and stays Stopped.

import type { SessionId } from "@orvlet/contracts";
import { lastTurnAnchorMessageId } from "../orvlet-protocol-v4/turn-interruption.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";
import { recordHasActiveTurn, saveTurnInterruptionEntry } from "./turn-interruption-host.js";

/** Upper bound for writing the markers; shutdown never waits longer for them. */
export const SHUTDOWN_MARKER_TIMEOUT_MS = 2_000;

export async function markRunningTurnsEndedForShutdown(context: OrvletProtocolAgentServerContext): Promise<number> {
  const store = context.deps.sessionStore;
  if (!store) return 0;
  const writes = [...context.sessions.values()]
    .filter((record) => !record.temporary && recordHasActiveTurn(record))
    .map(async (record) => {
      const sessionId = record.app.sessionId;
      const anchorMessageId = lastTurnAnchorMessageId(await store.messages({ sessionID: sessionId as SessionId }));
      if (!anchorMessageId) return 0;
      await saveTurnInterruptionEntry(store, sessionId, { kind: "marker", anchorMessageId, reason: "ended" });
      return 1;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<PromiseSettledResult<number>[]>((done) => {
    timer = setTimeout(() => done([]), SHUTDOWN_MARKER_TIMEOUT_MS);
  });
  const results = await Promise.race([Promise.allSettled(writes), timeout]);
  clearTimeout(timer);
  const written = results.reduce((sum, result) => sum + (result.status === "fulfilled" ? result.value : 0), 0);
  for (const result of results) {
    if (result.status === "rejected") {
      context.logger?.warn("A running turn could not be marked interrupted at shutdown", {
        event: "turn_interruption.shutdown_marker_failed",
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  }
  return written;
}
