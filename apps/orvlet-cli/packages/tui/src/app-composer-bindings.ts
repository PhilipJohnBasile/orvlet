import { useCallback, useMemo, useRef } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { DraftAttachment, SlashCommand, SlashSelectionState } from "./app-model.js";
import type { useEffortCommandController } from "./app-effort-command.js";
import type { useModelCommandController } from "./app-model-command.js";
import type { useModeCommandController } from "./app-mode-command.js";
import { filterSlashCommands, reconcileSlashSelection } from "./app-input.js";
import { resolveComposerSubmittedText } from "./app-submit-resolver.js";
import { collapseLargePaste, createPastePlaceholderStore, expandPastePlaceholders } from "./app-paste-placeholders.js";

interface TuiComposerBindingsInput {
  draft: string;
  slashCommands: readonly SlashCommand[];
  slashSelection: SlashSelectionState | undefined;
  draftRef: MutableRefObject<string>;
  setDraftState: Dispatch<SetStateAction<string>>;
  setDraftAttachments: Dispatch<SetStateAction<DraftAttachment[]>>;
  inputHistoryIndexRef: MutableRefObject<number>;
  inputHistoryDraftAttachmentsRef: MutableRefObject<DraftAttachment[] | undefined>;
  inputHistoryDraftRef: MutableRefObject<string | undefined>;
  effortCommand: ReturnType<typeof useEffortCommandController>;
  modelCommand: ReturnType<typeof useModelCommandController>;
  modeCommand: ReturnType<typeof useModeCommandController>;
  setSlashSelection: Dispatch<SetStateAction<SlashSelectionState | undefined>>;
}

export function useTuiComposerBindings({
  draft,
  slashCommands,
  slashSelection,
  draftRef,
  setDraftState,
  setDraftAttachments,
  inputHistoryIndexRef,
  inputHistoryDraftAttachmentsRef,
  inputHistoryDraftRef,
  effortCommand,
  modelCommand,
  modeCommand,
  setSlashSelection,
}: TuiComposerBindingsInput) {
  const filteredSlashCommands = useMemo(
    () => filterSlashCommands(draft, slashCommands),
    [draft, slashCommands],
  );
  // Large pastes become placeholders in the draft and expand when the message is sent (row 1912).
  const pasteStoreRef = useRef(createPastePlaceholderStore());
  const setDraftValue = useCallback(
    (typedValue: string) => {
      const value = collapseLargePaste(draftRef.current, typedValue, pasteStoreRef.current);
      draftRef.current = value;
      setDraftState(value);
      setDraftAttachments((current) =>
        current.filter((attachment) => value.includes(attachment.placeholder)),
      );
      inputHistoryIndexRef.current = 0;
      inputHistoryDraftAttachmentsRef.current = undefined;
      inputHistoryDraftRef.current = undefined;
      const nextModelSelection = modelCommand.reconcileDraft(value);
      const nextEffortSelection = nextModelSelection
        ? undefined
        : effortCommand.reconcileDraft(value);
      const nextModeSelection =
        nextModelSelection || nextEffortSelection ? undefined : modeCommand.reconcileDraft(value);
      if (nextModelSelection) {
        effortCommand.setSelection(undefined);
        modeCommand.setSelection(undefined);
      } else if (nextEffortSelection) {
        modelCommand.setSelection(undefined);
        modeCommand.setSelection(undefined);
      } else if (nextModeSelection) {
        effortCommand.setSelection(undefined);
        modelCommand.setSelection(undefined);
      }
      setSlashSelection(
        nextModelSelection || nextEffortSelection || nextModeSelection
          ? undefined
          : reconcileSlashSelection(value, slashCommands),
      );
    },
    [effortCommand, modeCommand, modelCommand, setDraftAttachments, slashCommands],
  );

  const resolveSubmittedText = useCallback(
    (submittedValue: string) => {
      const modelOption = modelCommand.selectedOption(submittedValue);
      const effortOption = modelOption ? undefined : effortCommand.selectedOption(submittedValue);
      const resolved = resolveComposerSubmittedText({
        effortOption,
        modeOption:
          modelOption || effortOption ? undefined : modeCommand.selectedOption(submittedValue),
        modelOption,
        slashCommands: filteredSlashCommands,
        slashSelection,
        submittedValue,
      });
      return expandPastePlaceholders(resolved, pasteStoreRef.current);
    },
    [effortCommand, filteredSlashCommands, modeCommand, modelCommand, slashSelection],
  );

  return { filteredSlashCommands, setDraftValue, resolveSubmittedText };
}
