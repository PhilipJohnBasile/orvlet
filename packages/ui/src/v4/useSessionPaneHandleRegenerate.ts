// Regenerate handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only switches the session model through the
// config barrier before retrying the turn; no pane state is written.
import { useCallback } from "react";
import type { ModelSelectionView } from "@orvlet/services";
import type {
  CommandAck,
  CommandType,
  ConversationRowTarget,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  isDifferentRegenerateModel,
  type RetryTurnOptions,
} from "@/v4/regenerateTurn.js";
import { completeNewModelSelection } from "@orvlet/provider";
import { logger } from "@/logger.js";

export interface SessionPaneHandleRegenerateInput {
  snapshotRef: { current: ConversationSnapshot | null };
  handleDraftSelectModel: (provider: string, model: string) => void;
  modelSelectionView: ModelSelectionView | null;
  configCommandBarrier: {
    enqueue<T>(command: () => Promise<T>): Promise<T>;
  };
  dispatchConfigCas: (
    type: CommandType,
    payload: Record<string, unknown>,
    options?: { initialBaseRevision?: number; targetSessionId?: string },
  ) => Promise<CommandAck | null>;
  dispatchRetryTurn: (
    target: ConversationRowTarget,
    followsFileRewind?: boolean,
  ) => Promise<CommandAck>;
  handleRetry: (target: ConversationRowTarget, followsFileRewind?: boolean) => void;
}

export function useSessionPaneHandleRegenerate({
  snapshotRef,
  handleDraftSelectModel,
  modelSelectionView,
  configCommandBarrier,
  dispatchConfigCas,
  dispatchRetryTurn,
  handleRetry,
}: SessionPaneHandleRegenerateInput) {
  // Regenerate (specs/conversation-actions.md): "Regenerate with" updates the composer's model (the
  // owner of the next submission) and switches the session model before retryTurn, in the same
  // barrier as other config commands, so the retry and later messages use the chosen model.
  const handleRegenerate = useCallback(
    (target: ConversationRowTarget, options?: RetryTurnOptions) => {
      const choice = options?.model;
      if (!isDifferentRegenerateModel(snapshotRef.current?.config, choice) || !choice) {
        handleRetry(target, options?.followsFileRewind === true);
        return;
      }
      handleDraftSelectModel(choice.provider, choice.model);
      const completed = modelSelectionView
        ? completeNewModelSelection(modelSelectionView, {
            providerId: choice.provider,
            modelId: choice.model,
          })
        : undefined;
      const thought = completed?.options?.reasoningLevel ?? "";
      void configCommandBarrier
        .enqueue(async () => {
          const ack = await dispatchConfigCas("switchModelConfig", {
            provider: choice.provider,
            model: choice.model,
            thought,
          });
          if (ack && ack.status !== "accepted" && ack.status !== "noop") {
            throw new Error(ack.reasonCode ?? "switchModelConfig rejected");
          }
          return dispatchRetryTurn(target, options?.followsFileRewind === true);
        })
        .then((ack) => {
          if (ack.status !== "accepted") {
            logger.warn(`[v4-pane] regenerate rejected: ${ack.status} ${ack.reasonCode ?? ""}`);
          }
        })
        .catch((error: unknown) => {
          logger.warn("[v4-pane] regenerate with model failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
    [
      configCommandBarrier,
      dispatchConfigCas,
      dispatchRetryTurn,
      handleDraftSelectModel,
      handleRetry,
      modelSelectionView,
    ],
  );
  return { handleRegenerate };
}
