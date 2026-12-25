/**
 * Model cycling (specs/scoped-models.md, "Model cycling"): the cycle shortcut switches the current
 * task (or new-task draft) to the next or previous model of the user's cycle list, through the model
 * picker's selection path, and announces it. Only the composer that has keyboard focus answers, so
 * split panes never switch together.
 */
import { useEffect, useRef, type RefObject } from "react";
import {
  formatModelDisplayName,
  resolveNextCycledModel,
  type ModelSelection,
} from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { isShortcutRecordingActive, matchesShortcutBinding } from "@/shortcuts/bindings.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";

export const EMPTY_CYCLE_LIST_MESSAGE =
  "Add models to the cycle list in Settings → Model providers.";

/** A cycle entry can be used when its model is configured (the model view lists only usable models). */
export function isCycleEntryUsable(
  view: ModelSelectionView | null | undefined,
  selection: ModelSelection,
): boolean {
  return Boolean(
    view?.providers
      .find((provider) => provider.providerId === selection.providerId)
      ?.models.some(
        (model) =>
          model.modelId === selection.modelId &&
          (model.config as { enabled?: boolean }).enabled !== false,
      ),
  );
}

export function useModelCycleShortcut(input: {
  /** An element inside this composer; the shortcut answers only while focus is in its form. */
  anchorRef: RefObject<HTMLElement | null>;
  disabled: boolean;
  modelSelectionView: ModelSelectionView | null;
  current: { provider: string; model: string; thought?: string } | null;
  onSelectModel: (provider: string, model: string, sourceModel: null) => void;
  onSelectThought: (thought: string, modelContext: { provider: string; model: string }) => void;
}): void {
  const { settings } = useSettings();
  const bindings = useEffectiveShortcutBindings();
  const stateRef = useRef({ ...input, list: settings?.modelCycleList ?? [], bindings });
  stateRef.current = { ...input, list: settings?.modelCycleList ?? [], bindings };

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const state = stateRef.current;
      if (state.disabled || event.defaultPrevented || event.isComposing || event.repeat) return;
      if (isShortcutRecordingActive()) return;
      const direction = (state.bindings.cycleModelForward ?? []).some((binding) =>
        matchesShortcutBinding(event, binding),
      )
        ? "forward"
        : (state.bindings.cycleModelBackward ?? []).some((binding) =>
              matchesShortcutBinding(event, binding),
            )
          ? "backward"
          : null;
      if (!direction) return;
      const form = state.anchorRef.current?.closest("form");
      const active = document.activeElement;
      if (!form || !active || !form.contains(active)) return;
      event.preventDefault();
      const current: ModelSelection | null = state.current
        ? {
            providerId: state.current.provider,
            modelId: state.current.model,
            ...(state.current.thought ? { options: { reasoningLevel: state.current.thought } } : {}),
          }
        : null;
      const next = resolveNextCycledModel({
        list: state.list,
        current,
        direction,
        isUsable: (selection) => isCycleEntryUsable(state.modelSelectionView, selection),
      });
      if (!next) {
        toast(EMPTY_CYCLE_LIST_MESSAGE);
        return;
      }
      const { selection } = next;
      state.onSelectModel(selection.providerId, selection.modelId, null);
      const level = selection.options?.reasoningLevel;
      if (level) state.onSelectThought(level, { provider: selection.providerId, model: selection.modelId });
      toast(`Model: ${formatModelDisplayName(selection.modelId)} (${next.position} of ${next.count})`);
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);
}
