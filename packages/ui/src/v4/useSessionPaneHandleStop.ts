// Stop handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only dispatches the stop command through the
// stop-request guard; no pane state is written.
import { useCallback } from "react";
import type { Dispatch, SetStateAction } from "react";
import type {
  CommandAck,
  CommandType,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { ComposerRestoreRequest } from "@/v4/ConversationComposer.js";
import { logger } from "@/logger.js";

export interface SessionPaneHandleStopInput {
  snapshotRef: { current: ConversationSnapshot | null };
  sessionId: string | null;
  composerDraftStateRef: { current: { hasContent: boolean; busy: boolean } };
  requestStop: (dispatch: () => Promise<CommandAck>) => void;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
  workspaceKey: string;
  setComposerRestoreRequest: Dispatch<SetStateAction<ComposerRestoreRequest | null>>;
  nextComposerRestoreRequestIdRef: { current: number };
}

export function useSessionPaneHandleStop({
  snapshotRef,
  sessionId,
  composerDraftStateRef,
  requestStop,
  dispatchCommand,
  workspaceKey,
  setComposerRestoreRequest,
  nextComposerRestoreRequestIdRef,
}: SessionPaneHandleStopInput) {
  // Difference between the button and the Esc; Normal info In production prohibited, you must go to the life cycle log.
  const handleStop = useCallback(
    (source: "button" | "escape") => {
      const current = snapshotRef.current;
      if (!sessionId || !current?.control.canStop) {
        logger.lifecycle.info("[v4-pane] stop Command is passed (uninterruptible)", {
          source,
          sessionId: sessionId ?? "",
        });
        return;
      }
      const foregroundExecutionId = current.control.activeWorks.find(
        (work) => work.foregroundExecutionId,
      )?.foregroundExecutionId;
      // Row #3402: Escape with an empty composer asks the host to reclaim the just-sent turn if no
      // assistant tokens or tool calls arrived; clicking Stop or editing a draft only stops generation.
      const reclaimIfUnstarted = source === "escape" && !composerDraftStateRef.current.hasContent;
      logger.lifecycle.info("[v4-pane] stop Order issued", {
        source,
        sessionId,
        foregroundExecutionId: foregroundExecutionId ?? "",
        reclaimIfUnstarted,
      });
      requestStop(() =>
        dispatchCommand(
          "stop",
          {
            ...(foregroundExecutionId ? { expectedForegroundExecutionId: foregroundExecutionId } : {}),
            ...(reclaimIfUnstarted ? { reclaimIfUnstarted: true } : {}),
          },
          sessionId,
        ).then(
          (ack) => {
            if (ack.status !== "accepted" && ack.status !== "noop" && ack.status !== "duplicate") {
              logger.lifecycle.warn(`[v4-pane] stop refused: ${ack.status} ${ack.reasonCode ?? ""}`);
            } else if (
              reclaimIfUnstarted &&
              ack.status === "accepted" &&
              ack.result?.type === "stopReclaimed" &&
              !composerDraftStateRef.current.hasContent
            ) {
              setComposerRestoreRequest({
                requestId: nextComposerRestoreRequestIdRef.current++,
                sessionId,
                workspaceKey,
                inputKind: ack.result.inputKind,
                text: ack.result.text,
                attachments: ack.result.attachments ?? [],
              });
            }
            return ack;
          },
          (error: unknown) => {
            logger.lifecycle.warn(`[v4-pane] stop failed: ${String(error)}`);
            throw error;
          },
        ),
      );
    },
    [dispatchCommand, requestStop, sessionId, workspaceKey],
  );
  return { handleStop };
}
