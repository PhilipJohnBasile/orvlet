// Select-model handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only updates the composer draft selection,
// offering compaction first when the target model cannot hold the
// current context.
import { useCallback } from "react";
import type { ModelSelectionView } from "@orvlet/services";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { ModelSelectionSource } from "@/v4/composer/V4ComposerToolbar.js";
import type { ConfirmDialogRequest } from "@/store/confirmDialogStore.js";
import { logger } from "@/logger.js";
import { planModelSwitchContextFit } from "@/lib/modelSwitchContextFit.js";

export interface SessionPaneHandleSelectModelInput {
  draftConfigRef: { current: { provider?: string; model?: string } };
  snapshotRef: { current: ConversationSnapshot | null };
  modelSelectionView: ModelSelectionView | null;
  handleDraftSelectModel: (provider: string, model: string) => void;
  confirmModelSwitch: (payload: ConfirmDialogRequest) => Promise<boolean>;
}

export function useSessionPaneHandleSelectModel({
  draftConfigRef,
  snapshotRef,
  modelSelectionView,
  handleDraftSelectModel,
  confirmModelSwitch,
}: SessionPaneHandleSelectModelInput) {
  const handleSelectModel = useCallback(
    (modelProvider: string, model: string, sourceModel: ModelSelectionSource | null) => {
      const resolvedProvider =
        modelProvider || draftConfigRef.current.provider || sourceModel?.provider || "";
      logger.debug("[v4-pane] onSelectModel", {
        modelProvider: resolvedProvider,
        model,
        branch: "composer-submission-intent",
      });
      // A model whose context cannot hold this task's context (specs/model-context-compaction.md,
      // "Switching to a smaller model"): offer to compact with the current model first; Cancel
      // keeps the current model.
      const targetContextWindow = modelSelectionView?.providers
        .find((candidate) => candidate.providerId === resolvedProvider)
        ?.models.find((candidate) => candidate.modelId === model)?.config.properties?.contextWindow;
      const plan = planModelSwitchContextFit({
        usedTokens: snapshotRef.current?.usage?.contextWindow?.usedTokens,
        targetContextWindow,
      });
      const isCurrentModel =
        draftConfigRef.current.provider === resolvedProvider && draftConfigRef.current.model === model;
      if (plan.kind !== "compact_first" || isCurrentModel) {
        handleDraftSelectModel(resolvedProvider, model);
        return;
      }
      const format = new Intl.NumberFormat("en-US");
      void confirmModelSwitch({
        testId: "model-switch-compact-dialog",
        title: `Compact before switching to ${model}?`,
        description:
          `This task's context is about ${format.format(plan.usedTokens)} tokens, and ${model} holds about ` +
          `${format.format(plan.targetLimit)}. Before your next message runs on ${model}, Orvlet summarizes the task ` +
          "with the current model, and the transcript shows the size before and after. Nothing is cut off silently.",
        confirmLabel: "Compact and switch",
        cancelLabel: "Keep current model",
      }).then((confirmed) => {
        logger.info("[v4-pane] model switch needs compaction", {
          confirmed,
          model,
          modelProvider: resolvedProvider,
          targetLimit: plan.targetLimit,
          usedTokens: plan.usedTokens,
        });
        if (confirmed) handleDraftSelectModel(resolvedProvider, model);
      });
    },
    [confirmModelSwitch, draftConfigRef, handleDraftSelectModel, modelSelectionView],
  );
  return { handleSelectModel };
}
