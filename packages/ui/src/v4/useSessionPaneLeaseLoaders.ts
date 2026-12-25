// Lease subscribe-retry and load-older handlers for SessionPane
// (extracted from SessionPane.tsx, row 3494). Both callbacks only
// delegate to the current lease store; no pane state is written.
import { useCallback } from "react";
import type { SessionLease } from "@/v4/sessionDataLayer.js";

export interface SessionPaneLeaseLoadersInput {
  lease: SessionLease | null;
}

export function useSessionPaneLeaseLoaders({ lease }: SessionPaneLeaseLoadersInput) {
  const handleRetrySubscribe = useCallback(() => {
    void lease?.store.retry();
  }, [lease]);

  // loadOlder Starting (to the top of the automatic pre-setting). store Internal one-flight defense.
  const handleLoadOlder = useCallback(() => {
    return lease?.store.loadOlder();
  }, [lease]);
  return { handleRetrySubscribe, handleLoadOlder };
}
