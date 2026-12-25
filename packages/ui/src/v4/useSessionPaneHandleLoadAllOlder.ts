// Load-all-older handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only delegates to the lease
// store, or reports a stale result when there is no lease.
import { useCallback } from "react";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import type { ConversationTurnNavigatorHydrationResult } from "@/v4/conversationTurnNavigatorHelpers.js";

export interface SessionPaneHandleLoadAllOlderInput {
  lease: SessionLease | null;
  snapshotLogEpoch: string | undefined;
}

export function useSessionPaneHandleLoadAllOlder({
  lease,
  snapshotLogEpoch,
}: SessionPaneHandleLoadAllOlderInput) {
  const handleLoadAllOlder = useCallback((): Promise<ConversationTurnNavigatorHydrationResult> => {
    return lease
      ? lease.store.loadAllOlder()
      : Promise.resolve({
          status: "stale" as const,
          logEpoch: snapshotLogEpoch ?? "unknown",
        });
  }, [lease, snapshotLogEpoch]);
  return { handleLoadAllOlder };
}
