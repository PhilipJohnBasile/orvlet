// Retry handler for SessionPane (extracted from SessionPane.tsx, row 3494).
// The callback only fires the retry-turn dispatch and logs rejections;
// no pane state is written.
import { useCallback } from "react";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import type { ConversationRowTarget } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";

export interface SessionPaneHandleRetryInput {
  dispatchRetryTurn: (
    target: ConversationRowTarget,
    followsFileRewind?: boolean,
  ) => Promise<CommandAck>;
}

export function useSessionPaneHandleRetry({ dispatchRetryTurn }: SessionPaneHandleRetryInput) {
  const handleRetry = useCallback(
    (target: ConversationRowTarget, followsFileRewind = false) => {
      void dispatchRetryTurn(target, followsFileRewind)
        .then((ack) => {
          if (ack.status !== "accepted") {
            logger.warn(`[v4-pane] retry being rejected: ${ack.status} ${ack.reasonCode ?? ""}`);
          }
        })
        .catch((error: unknown) => {
          logger.warn("[v4-pane] retry Submitted failure", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
    [dispatchRetryTurn],
  );
  return { handleRetry };
}
