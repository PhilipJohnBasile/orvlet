// Config-CAS dispatch for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback retries stale configuration commands against
// the CLI's revision at decision; no pane state is written.
import { useCallback } from "react";
import type {
  CommandAck,
  CommandType,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import { isProviderNotReadyError } from "@/lib/chatPrepareError.js";
import { recordV4CommandAck } from "@/v4/commandAckObservability.js";
import { logger } from "@/logger.js";

export interface SessionPaneDispatchConfigCasInput {
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
  sessionId: string | null;
  snapshotRef: { current: ConversationSnapshot | null };
  prewarmBindingRef: { current: { sessionId?: string | null } | null | undefined };
}

export function useSessionPaneDispatchConfigCas({
  dispatchCommand,
  sessionId,
  snapshotRef,
  prewarmBindingRef,
}: SessionPaneDispatchConfigCasInput) {
  // Configuration CAS the order stale Re-examination of the model→Thinking in depth→When the mode continues to operate, the previous command
  // revision bump It may not be returned to the local projection, directly using the local revision will be CAS judgment stale.
  // stale ack with revisionAtDecision (CLI current revision), It can be re-tested (with a limit) 3 The next).
  // m5: The goal = effective session (Joined session or draft pre-heated session); projections must be with the goal
  // The source ( snapshot.sessionId Prevent pre-heat exchange instantly with error revision.
  const dispatchConfigCas = useCallback(
    async (
      type: CommandType,
      payload: Record<string, unknown>,
      options?: { initialBaseRevision?: number; targetSessionId?: string },
    ): Promise<CommandAck | null> => {
      const targetSessionId =
        options?.targetSessionId ?? sessionId ?? prewarmBindingRef.current?.sessionId ?? null;
      const current = snapshotRef.current;
      if (!targetSessionId) {
        recordV4CommandAck({
          type: `ui:${type}`,
          status: "skipped",
          reasonCode: "no-session",
          at: Date.now(),
        });
        return null;
      }
      // When a draft prewarm session is created before a snapshot is projected, base revision defaults to 0.
      // CAS handles stale revision retries, so starting from revision 0 ensures commands are dispatched
      // rather than incorrectly treating unprojected state as a success.
      let baseRevision =
        options?.initialBaseRevision ??
        (current?.sessionId === targetSessionId ? current.revision : 0);
      let lastAck: CommandAck | null = null;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const ack = await dispatchCommand(type, payload, targetSessionId, baseRevision);
          lastAck = ack;
          if (ack.status === "stale") {
            baseRevision = ack.revisionAtDecision;
            continue;
          }
          if (ack.status !== "accepted" && ack.status !== "noop") {
            logger.warn(`[v4-pane] ${type} being rejected: ${ack.status} ${ack.reasonCode ?? ""}`);
          }
          return ack;
        }
        logger.warn(`[v4-pane] ${type} continuously stale, Leave the re-examination`);
        return lastAck;
      } catch (error) {
        if (isProviderNotReadyError(error)) {
          // provider readiness Competition is set up CAS and sweetened null The first will be written again
          // missing-ack, The draft page cannot be restored to the model configuration guidelines. the certainty start-up door block must be thrown up as originally.
          throw error;
        }
        // Production renderer The log is closed, and the unusual is also entering ack Drop the pump, to avoid the loss of silence.
        recordV4CommandAck({
          type: `ui:${type}`,
          status: "dispatch-error",
          reasonCode: String(error),
          at: Date.now(),
        });
        logger.warn(`[v4-pane] ${type} failed: ${String(error)}`);
        return null;
      }
    },
    [dispatchCommand, sessionId],
  );
  return { dispatchConfigCas };
}
