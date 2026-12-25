// Continue-stopped-run handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The hook owns the pending state and only
// sends one ordinary follow-up when the run is stopped and idle.
import { useCallback, useRef, useState } from "react";
import type { CommandAck, CommandType, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { toast } from "@/components/ui/toast.js";
import { STOPPED_RUN_CONTINUE_TEXT } from "@/v4/StoppedRunContinueBanner.js";

export interface SessionPaneHandleContinueStoppedRunInput {
  snapshotRef: { current: ConversationSnapshot | null };
  sessionId: string | null;
  readOnly: boolean;
  composerHasContent: boolean;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
  intl: IntlInstance;
}

export function useSessionPaneHandleContinueStoppedRun({
  snapshotRef,
  sessionId,
  readOnly,
  composerHasContent,
  dispatchCommand,
  intl,
}: SessionPaneHandleContinueStoppedRunInput) {
  // A stopped or failed run with nothing queued: Continue sends one ordinary follow-up (row 3134).
  const [continuePending, setContinuePending] = useState(false);
  const pendingContinuation = useRef<string | null>(null);
  const handleContinueStoppedRun = useCallback(() => {
    if (!sessionId || readOnly || pendingContinuation.current === sessionId ||
        composerHasContent || snapshotRef.current?.interruption || snapshotRef.current?.control.canStop ||
        snapshotRef.current?.queue.items.length) return;
    pendingContinuation.current = sessionId;
    setContinuePending(true);
    void dispatchCommand("sendText", { text: STOPPED_RUN_CONTINUE_TEXT }, sessionId, undefined, snapshotRef.current?.logEpoch)
      .then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "duplicate") {
          toast(ack.message ?? intl.formatMessage({ id: "interruptedTurn.failed" }), { variant: "warning" });
        }
      })
      .catch(() => toast(intl.formatMessage({ id: "interruptedTurn.failed" }), { variant: "warning" }))
      .finally(() => {
        if (pendingContinuation.current !== sessionId) return;
        pendingContinuation.current = null;
        setContinuePending(false);
      });
  }, [composerHasContent, dispatchCommand, intl, readOnly, sessionId]);
  return { handleContinueStoppedRun, continuePending };
}
