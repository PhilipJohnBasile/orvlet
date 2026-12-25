// Row-action handlers for SessionPane (extracted from SessionPane.tsx, row 3494).
// Each handler only forwards one row action through dispatchCommand or reads
// the latest projection through snapshotRef; no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { describeAssistantEditRejection } from "@/v4/assistantEditRejection.js";
import type { AssistantMessageEditHandler } from "@/v4/AssistantMessageEditDialog.js";

export interface SessionPaneRowActionHandlersInput {
  sessionId: string | null;
  snapshotRef: { current: ConversationSnapshot | null };
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
}

export function useSessionPaneRowActionHandlers({
  sessionId,
  snapshotRef,
  dispatchCommand,
}: SessionPaneRowActionHandlersInput) {
  const handlePauseApprovalReviewer = useCallback(
    async (interactionId: string): Promise<boolean> => {
      if (!sessionId) return false;
      const ack = await dispatchCommand(
        "snoozeInteractionAutoResolution",
        { interactionId },
        sessionId,
      );
      return ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop";
    },
    [dispatchCommand, sessionId],
  );

  // One fresh retry of a tool call the user denied (specs/denied-action-retry.md); the log epoch of
  // the projection the row was rendered from fences it to this run of the task.
  const handleRetryDeniedToolCall = useCallback(
    async (target: { rowId: number; entityId: string }, actionDigest: string): Promise<boolean> => {
      if (!sessionId) return false;
      const ack = await dispatchCommand(
        "retryDeniedToolCall",
        { target, actionDigest },
        sessionId,
        undefined,
        snapshotRef.current?.logEpoch,
      );
      return ack.status === "accepted" || ack.status === "duplicate";
    },
    [dispatchCommand, sessionId],
  );

  // Edit the answer and/or thinking text of a finished assistant message (specs/assistant-message-edit.md).
  // A CAS command: the base revision is the projection the user edited from.
  const handleEditAssistantMessage = useCallback<AssistantMessageEditHandler>(
    async (target, edit) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return { ok: false, message: "The task is not ready to edit." };
      const ack = await dispatchCommand(
        "editAssistantMessage",
        { target, ...edit },
        sessionId,
        current.revision,
        current.logEpoch,
      );
      if (ack.status === "accepted" || ack.status === "duplicate") return { ok: true };
      return { ok: false, message: describeAssistantEditRejection(ack.reasonCode) };
    },
    [dispatchCommand, sessionId],
  );
  const getAssistantReasoningText = useCallback((entityId: string): string | undefined => {
    const row = snapshotRef.current?.rows.window.find(
      (candidate) => candidate.kind === "reasoning" && candidate.entityId === entityId,
    );
    return row?.kind === "reasoning" ? row.text : undefined;
  }, []);
  return {
    handlePauseApprovalReviewer,
    handleRetryDeniedToolCall,
    handleEditAssistantMessage,
    getAssistantReasoningText,
  };
}
