// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Applies a pending Studio / Model Library / Local Models "Use in chat" handoff to the primary
 * SessionPane's composer selection once the model is present in ModelSelectionView.
 */
import { useEffect, useRef } from "react";
import { formatModelDisplayName } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import {
  COMPOSER_MODEL_HANDOFF_EVENT,
  COMPOSER_THOUGHT_HANDOFF_EVENT,
  composerHandoffWorkspaceKey,
  hasModelInSelectionView,
  peekPendingComposerModelHandoff,
  takePendingComposerModelHandoff,
  takePendingComposerThoughtHandoff,
  type ComposerHandoffSelectionView,
} from "@/lib/composerModelHandoff.js";
import { useDraftExternalAgentStore } from "@/store/draftExternalAgentStore.js";
import { formatReasoningLevelLabel } from "@/v4/configChangeNotice.js";

const UNAVAILABLE_FALLBACK_MS = 1_500;

export function useComposerModelHandoff(params: {
  enabled: boolean;
  workspacePath: string;
  workspaceIdentity?: string;
  isDraft: boolean;
  view: ComposerHandoffSelectionView | null;
  reloadModelSelection: () => void;
  select: (providerId: string, modelId: string) => void;
  selectThought?: (thought: string, modelContext: { provider: string; model: string }) => void;
  currentSelection?: { readonly providerId?: string; readonly modelId?: string } | null;
}): void {
  const {
    enabled,
    workspacePath,
    workspaceIdentity,
    isDraft,
    view,
    reloadModelSelection,
    select,
    selectThought,
    currentSelection,
  } = params;
  const workspaceKey = composerHandoffWorkspaceKey(workspacePath, workspaceIdentity);
  const reloadedAtRef = useRef<number | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const clearFallbackTimer = () => {
      if (fallbackTimerRef.current !== null) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
    };

    if (!enabled || !workspaceKey) {
      clearFallbackTimer();
      return;
    }

    const apply = () => {
      const pending = peekPendingComposerModelHandoff(workspaceKey);
      if (!pending) {
        clearFallbackTimer();
        return;
      }
      if (!view) return;

      if (hasModelInSelectionView(view, pending.providerId, pending.modelId)) {
        clearFallbackTimer();
        const taken = takePendingComposerModelHandoff(workspaceKey);
        if (!taken) return;
        reloadedAtRef.current = null;
        if (isDraft) {
          useDraftExternalAgentStore.getState().choose(workspaceKey, null);
        }
        select(taken.providerId, taken.modelId);
        if (taken.reasoningLevel !== undefined && selectThought) {
          selectThought(taken.reasoningLevel, {
            provider: taken.providerId,
            model: taken.modelId,
          });
        }
        const displayName = taken.label ?? formatModelDisplayName(taken.modelId);
        const message = taken.adapterId
          ? `Switched chat to ${displayName} (adapter ${taken.adapterId}).`
          : taken.reasoningLevel
            ? `Switched chat to ${displayName} (${formatReasoningLevelLabel(taken.reasoningLevel)}).`
            : `Switched chat to ${displayName}.`;
        toast(message, { dedupeKey: "composer-model-handoff" });
        return;
      }

      if (reloadedAtRef.current !== pending.at) {
        reloadedAtRef.current = pending.at;
        reloadModelSelection();
        clearFallbackTimer();
        fallbackTimerRef.current = setTimeout(() => {
          const stillPending = peekPendingComposerModelHandoff(workspaceKey);
          if (!stillPending || stillPending.at !== pending.at) return;
          takePendingComposerModelHandoff(workspaceKey);
          reloadedAtRef.current = null;
          const displayName = stillPending.label ?? formatModelDisplayName(stillPending.modelId);
          toast(
            `${displayName} is not available in this workspace's model list. Switch to a local workspace or check Models settings.`,
            { variant: "warning", durationMs: 6_000, dedupeKey: "composer-model-handoff" },
          );
        }, UNAVAILABLE_FALLBACK_MS);
      }
    };

    const applyThought = () => {
      if (!selectThought) return;
      const taken = takePendingComposerThoughtHandoff(workspaceKey);
      if (!taken) return;
      selectThought(taken.reasoningLevel, {
        provider: currentSelection?.providerId?.trim() ?? "",
        model: currentSelection?.modelId?.trim() ?? "",
      });
      const levelLabel = taken.label ?? formatReasoningLevelLabel(taken.reasoningLevel);
      toast(`Switched reasoning depth to ${levelLabel}.`, {
        dedupeKey: "composer-thought-handoff",
      });
    };

    apply();
    applyThought();
    window.addEventListener(COMPOSER_MODEL_HANDOFF_EVENT, apply);
    window.addEventListener(COMPOSER_THOUGHT_HANDOFF_EVENT, applyThought);
    return () => {
      clearFallbackTimer();
      window.removeEventListener(COMPOSER_MODEL_HANDOFF_EVENT, apply);
      window.removeEventListener(COMPOSER_THOUGHT_HANDOFF_EVENT, applyThought);
    };
  }, [
    currentSelection?.modelId,
    currentSelection?.providerId,
    enabled,
    isDraft,
    reloadModelSelection,
    select,
    selectThought,
    view,
    workspaceKey,
  ]);
}
