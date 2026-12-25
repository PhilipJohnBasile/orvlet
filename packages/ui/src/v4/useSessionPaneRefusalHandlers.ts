// Refusal and output-limit handlers for SessionPane (extracted from SessionPane.tsx, row 3494).
// Each handler only forwards one command through dispatchCommand or the send
// ref; no pane state is written.
import { useCallback, useMemo } from "react";
import type { CommandAck, CommandType, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { OUTPUT_LIMIT_CONTINUE_PROMPT } from "@orvlet/shared/task-routing";
import { toast } from "@/components/ui/toast.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { retryWithModel } from "@/v4/retryWithModel.js";
import { dispatchRetryTurnWithRebase } from "@/v4/regenerateTurn.js";

export interface SessionPaneRefusalHandlersInput {
  sessionId: string | null;
  readOnly: boolean;
  intl: IntlInstance;
  snapshot: ConversationSnapshot | null | undefined;
  snapshotRef: { current: ConversationSnapshot | null };
  sendTextRef: { current: ((text: string) => Promise<unknown>) | null };
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
  handleDraftSelectModel: (modelProvider: string, model: string) => void;
}

export function useSessionPaneRefusalHandlers({
  sessionId,
  readOnly,
  intl,
  snapshot,
  snapshotRef,
  sendTextRef,
  dispatchCommand,
  handleDraftSelectModel,
}: SessionPaneRefusalHandlersInput) {
  const handleContinueAfterOutputLimit = useCallback(() => {
    if (!sessionId || readOnly) return;
    void sendTextRef.current?.(OUTPUT_LIMIT_CONTINUE_PROMPT);
  }, [sessionId, readOnly]);
  // "Retry with another model" after a refusal (specs/model-routing-and-review-loops.md): the
  // latest retryable turn is sent again on the chosen model with the existing retryTurn command.
  const handleRetryWithModel = useCallback(
    (choice: { providerId: string; modelId: string }) => {
      const current = snapshotRef.current;
      if (!sessionId || readOnly || !current) return;
      const failed = (message?: string) =>
        toast(message ?? intl.formatMessage({ id: "chat.modelRefused.retryFailed" }), {
          variant: "warning",
        });
      void retryWithModel({
        rows: current.rows.window,
        choice,
        dispatch: (payload) =>
          dispatchRetryTurnWithRebase(
            (baseRevision) =>
              dispatchCommand("retryTurn", payload, sessionId, baseRevision, current.logEpoch),
            current.revision,
            false,
          ),
        // The chosen model is the task's model from now on, so the picker must show it.
        selectComposerModel: handleDraftSelectModel,
      })
        .then((outcome) => {
          if (outcome.status === "noTarget") failed();
          else if (outcome.status === "rejected") failed(outcome.message);
        })
        .catch(() => failed());
    },
    [dispatchCommand, sessionId, readOnly, intl, handleDraftSelectModel],
  );
  // Safer follow-ups of a refusal notice (row 2417): the latest real user request is quoted, and a
  // chosen follow-up is sent as the next message with the ordinary sendText command.
  const refusedRequestText = useMemo(() => {
    const rows = snapshot?.rows.window ?? [];
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (row?.kind === "userInput" && (row.origin === undefined || row.origin === "realUser")) return row.text;
    }
    return undefined;
  }, [snapshot?.rows.window]);
  const handleSendSaferFollowUp = useCallback(
    (prompt: string) => {
      if (!sessionId || readOnly) return;
      void dispatchCommand("sendText", { text: prompt }, sessionId, undefined, snapshotRef.current?.logEpoch)
        .then((ack) => {
          if (ack.status !== "accepted" && ack.status !== "duplicate") {
            toast(ack.message ?? intl.formatMessage({ id: "chat.modelRefused.followUpFailed" }), { variant: "warning" });
          }
        })
        .catch(() => toast(intl.formatMessage({ id: "chat.modelRefused.followUpFailed" }), { variant: "warning" }));
    },
    [dispatchCommand, sessionId, readOnly, intl],
  );
  return {
    handleContinueAfterOutputLimit,
    handleRetryWithModel,
    refusedRequestText,
    handleSendSaferFollowUp,
  };
}
