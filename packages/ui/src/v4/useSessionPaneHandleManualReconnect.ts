// Manual-reconnect handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The hook owns the reconnect-window key and
// only restarts a blocked agent runtime before resubscribing.
import { useCallback, useState } from "react";
import type { IOrvletAgentService } from "@orvlet/services";
import { logger } from "@/logger.js";

export interface SessionPaneHandleManualReconnectInput {
  handleRetrySubscribe: () => void;
  orvletAgentService: IOrvletAgentService;
  workspaceIdentity: string | null | undefined;
  workspacePath: string;
}

export function useSessionPaneHandleManualReconnect({
  handleRetrySubscribe,
  orvletAgentService,
  workspaceIdentity,
  workspacePath,
}: SessionPaneHandleManualReconnectInput) {
  const [reconnectWindowKey, setReconnectWindowKey] = useState(0);
  const handleManualReconnect = useCallback(() => {
    setReconnectWindowKey((key) => key + 1);
    // An explicit Reconnect is the same user ask as the start-blocked banner's Try again: when the
    // supervisor stopped restarting the runtime (crash-loop stop), clear the stop and start it once
    // before resubscribing, so one press recovers the task (specs/session-auto-reconnect.md). The
    // automatic retries below never do this. A runtime that fails again re-blocks through the
    // start-block event; the resubscribe then reports the fresh failure.
    const target = {
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    };
    void (async () => {
      try {
        const block = await orvletAgentService.getAgentRuntimeStartBlock?.(target);
        if (block) await orvletAgentService.retryAgentRuntimeStart?.(target);
      } catch (error: unknown) {
        logger.warn("[session] Reconnect could not restart the agent runtime", { error });
      }
      handleRetrySubscribe();
    })();
  }, [handleRetrySubscribe, orvletAgentService, workspaceIdentity, workspacePath]);
  return { handleManualReconnect, reconnectWindowKey };
}
