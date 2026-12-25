import type { UseTuiKeyboardControlsOptions } from "./app-keyboard-options.js";
import type { KeyEvent } from "@mbears/opentui-core";
import { useKeyboard } from "@mbears/opentui-react";
import { useCallback, useRef } from "react";
import { handleApprovalKey } from "./app-approval.js";
import { handleSelectionKey } from "./app-input.js";
import {
  CTRL_C_EXIT_PROMPT,
  PROMPT_DRAFT_CLEARED_STATUS,
  completeEffortCommand,
  completeModeCommand,
  completeModelCommand,
  completeSlashCommand,
  createCtrlCExitGuard,
  type CtrlCExitGuard,
  resetCtrlCExitGuard,
  resolveCtrlCExitIntent,
  shouldClearPromptDraftOnCtrlC,
  shouldHandleInputHistoryNavigation,
  workflowExpansionActionFor,
} from "./app-keyboard-helpers.js";
import { handleSuggestionNavigationKey } from "./app-keyboard-suggestions.js";
import { createSidebarShortcutState, type SidebarShortcutState } from "./app-sidebar-shortcut.js";
import { handleSidebarShortcutKey } from "./app-sidebar-keyboard.js";
import { latestRetryableCompactCommand } from "./app-compact-timeline.js";
import { handleTuiPreferenceKey, keyMatchesAction, keymapOf } from "./app-vim-keyboard.js";
import {
  handleV508CommandKey,
  handleV508LeaderFirst,
  handleV508OverlayKey,
  restoreClearedDraftOnUp,
  saveClearedDraft,
} from "./app-v508-keys.js";

export {
  CTRL_C_EXIT_CONFIRMATION_WINDOW_MS,
  completeEffortCommand,
  completeModeCommand,
  completeModelCommand,
  completeSlashCommand,
  createCtrlCExitGuard,
  isModeSwitchKey,
  resetCtrlCExitGuard,
  resolveCtrlCExitIntent,
  shouldHandleInputHistoryNavigation,
} from "./app-keyboard-helpers.js";

export function useTuiKeyboardControls({
  readOnlyView,
  transcriptSearch,
  abortControllerRef,
  approvalQueue,
  busy,
  copyCurrentSelection,
  draftValue,
  workflowExpansion,
  filteredEffortOptions,
  filteredModeOptions,
  filteredModelOptions,
  filteredSlashCommands,
  handleFileMentionKey,
  inputHistoryActive,
  messages,
  effortSelection,
  modelSelection,
  modeSelection,
  onExit,
  pasteClipboardImage,
  recallNextInput,
  recallPreviousInput,
  selection,
  setApprovalQueue,
  setDraftAttachments,
  setDraftValue,
  setEffortSelection,
  setModelSelection,
  setModeSelection,
  setSelection,
  setSlashSelection,
  setStatus,
  slashSelection,
  submitValue,
  switchMode,
  toggleSidebar,
  toggleSidebarSection,
  preferences, editorRef, v508,
}: UseTuiKeyboardControlsOptions): void {
  const keymap = keymapOf(preferences);
  const ctrlCExitGuardRef = useRef<CtrlCExitGuard>(createCtrlCExitGuard());
  const sidebarShortcutRef = useRef<SidebarShortcutState>(createSidebarShortcutState());

  useKeyboard(
    useCallback(
      (key: KeyEvent) => {
        if (key.eventType === "release") return;

        if (readOnlyView) {
          resetCtrlCExitGuard(ctrlCExitGuardRef.current);
          if (
            handleSidebarShortcutKey({
              consumeKey,
              key,
              nowMs: Date.now(),
              setStatus,
              shortcutState: sidebarShortcutRef.current,
              toggleSidebar,
              toggleSidebarSection,
            })
          )
            return;
          if (key.name === "escape") {
            consumeKey(key);
            readOnlyView.back();
          } else if ((key.name === "c" || key.name === "y") && key.ctrl) {
            consumeKey(key);
            copyCurrentSelection();
          } else if (
            !["up", "down", "left", "right", "pageup", "pagedown", "home", "end"].includes(key.name)
          ) {
            consumeKey(key);
          }
          return;
        }

        const approval = approvalQueue[0];
        if (approval) {
          resetCtrlCExitGuard(ctrlCExitGuardRef.current);
          consumeKey(key);
          handleApprovalKey(key, approval, setApprovalQueue, setStatus);
          return;
        }

        if (selection) {
          resetCtrlCExitGuard(ctrlCExitGuardRef.current);
          consumeKey(key);
          handleSelectionKey(key, selection, setSelection, setStatus, submitValue, () => {
            abortControllerRef.current?.abort();
          });
          return;
        }

        // An open leader panel or the leader key itself comes before the old Ctrl+X sidebar prefix,
        // which stays active only when the leader is off (specs/tui-v508-terminal-additions.md).
        if (handleV508LeaderFirst(v508, key)) {
          consumeKey(key);
          resetCtrlCExitGuard(ctrlCExitGuardRef.current);
          return;
        }

        if (
          handleSidebarShortcutKey({
            consumeKey,
            key,
            nowMs: Date.now(),
            setStatus,
            shortcutState: sidebarShortcutRef.current,
            toggleSidebar,
            toggleSidebarSection,
          })
        ) {
          resetCtrlCExitGuard(ctrlCExitGuardRef.current);
          return;
        }

        if (key.name === "c" && key.ctrl) {
          consumeKey(key);
          if (copyCurrentSelection()) {
            resetCtrlCExitGuard(ctrlCExitGuardRef.current);
            return;
          }

          if (shouldClearPromptDraftOnCtrlC(draftValue)) {
            resetCtrlCExitGuard(ctrlCExitGuardRef.current);
            saveClearedDraft(v508, draftValue);
            setDraftValue("");
            setDraftAttachments([]);
            setStatus(PROMPT_DRAFT_CLEARED_STATUS);
            return;
          }

          // A single Ctrl-C used to exit immediately, which made long sessions easy to lose.
          if (resolveCtrlCExitIntent(ctrlCExitGuardRef.current, Date.now()) === "confirm_exit") {
            abortControllerRef.current?.abort();
            onExit(0);
            return;
          }

          setStatus(CTRL_C_EXIT_PROMPT);
          return;
        }

        resetCtrlCExitGuard(ctrlCExitGuardRef.current);

        // Leader overlay and prompt-history search (specs/tui-v508-terminal-additions.md).
        if (handleV508OverlayKey(v508, key)) {
          consumeKey(key);
          return;
        }

        // Transcript search (specs/tui.md): the open bar takes every key; the key opens it.
        if (transcriptSearch?.state) {
          consumeKey(key);
          transcriptSearch.handleKey(key);
          return;
        }
        if (transcriptSearch && keyMatchesAction(keymap, "searchTranscript", key)) {
          consumeKey(key);
          transcriptSearch.open();
          return;
        }

        const vimInput = { draftValue, setDraftValue, submitValue, recallPreviousInput, recallNextInput, editorRef, setStatus };
        if (preferences && handleTuiPreferenceKey(key, preferences, vimInput)) {
          consumeKey(key);
          return;
        }

        if (keyMatchesAction(keymap, "copySelection", key)) {
          consumeKey(key);
          if (!copyCurrentSelection()) setStatus("No selected text to copy.");
          return;
        }

        if (key.name === "r" && key.ctrl) {
          const compactRetryCommand = latestRetryableCompactCommand(messages);
          if (compactRetryCommand) {
            consumeKey(key);
            if (busy) {
              setStatus("Agent is still responding.");
              return;
            }
            void submitValue(compactRetryCommand, { preserveSelection: true });
            return;
          }
        }

        if (handleV508CommandKey(v508, keymap, key)) {
          consumeKey(key);
          return;
        }

        // Mode switching belongs to the composer, including while @ suggestions
        // are open; file completion must only receive the remaining Tab keys.
        if (keyMatchesAction(keymap, "switchMode", key)) {
          consumeKey(key);
          void switchMode();
          return;
        }

        if (handleFileMentionKey(key)) {
          consumeKey(key);
          return;
        }

        if (key.name === "tab") {
          consumeKey(key);
          if (completeModelCommand(filteredModelOptions, modelSelection, setDraftValue)) {
            setModelSelection(undefined);
            return;
          }
          if (completeEffortCommand(filteredEffortOptions, effortSelection, setDraftValue)) {
            setEffortSelection(undefined);
            return;
          }
          if (completeModeCommand(filteredModeOptions, modeSelection, setDraftValue)) {
            setModeSelection(undefined);
            return;
          }
          if (completeSlashCommand(filteredSlashCommands, slashSelection, setDraftValue)) {
            setSlashSelection(undefined);
          }
          return;
        }

        if (key.name === "escape") {
          consumeKey(key);
          if (modelSelection) {
            setModelSelection(undefined);
            setStatus("Model suggestions dismissed.");
            return;
          }
          if (effortSelection) {
            setEffortSelection(undefined);
            setStatus("Effort suggestions dismissed.");
            return;
          }
          if (modeSelection) {
            setModeSelection(undefined);
            setStatus("Mode suggestions dismissed.");
            return;
          }
          if (slashSelection) {
            setSlashSelection(undefined);
            setStatus("Slash suggestions dismissed.");
            return;
          }
          if (busy) {
            abortControllerRef.current?.abort();
            setStatus("Pausing current output...");
            return;
          }
          setStatus("No active output to pause. Press Ctrl-C twice to exit.");
          return;
        }

        if (
          handleSuggestionNavigationKey({
            consumeKey,
            effortSelection,
            filteredEffortOptions,
            filteredModeOptions,
            filteredModelOptions,
            filteredSlashCommands,
            key,
            modelSelection,
            modeSelection,
            setEffortSelection,
            setModeSelection,
            setModelSelection,
            setSlashSelection,
            slashSelection,
          })
        ) {
          return;
        }

        if (restoreClearedDraftOnUp(v508, key, draftValue, inputHistoryActive, setStatus)) {
          consumeKey(key);
          return;
        }

        if (
          key.name === "up" &&
          shouldHandleInputHistoryNavigation({ draftValue, inputHistoryActive })
        ) {
          consumeKey(key);
          void recallPreviousInput();
          return;
        }

        if (
          key.name === "down" &&
          shouldHandleInputHistoryNavigation({ draftValue, inputHistoryActive })
        ) {
          consumeKey(key);
          void recallNextInput();
          return;
        }

        // `+` / `-` opened/Take all of it workflow The card ( spec There is no card selection mechanism, it only works on the whole).
        // Keyboard and two layers of the door (the draft is empty) + At least one card) is all collected in a pure function and can be directly tested.
        const workflowExpansionKey = workflowExpansionActionFor({
          key,
          draftValue,
          hasCards: workflowExpansion?.hasCards ?? false,
        });
        if (workflowExpansionKey && workflowExpansion) {
          consumeKey(key);
          if (workflowExpansionKey === "expand") workflowExpansion.expandAll();
          else workflowExpansion.collapseAll();
          return;
        }

        if (keyMatchesAction(keymap, "clearDraft", key)) {
          consumeKey(key);
          saveClearedDraft(v508, draftValue);
          setDraftValue("");
          setDraftAttachments([]);
          setStatus(PROMPT_DRAFT_CLEARED_STATUS);
          return;
        }

        if (keyMatchesAction(keymap, "pasteImage", key)) {
          consumeKey(key);
          void pasteClipboardImage();
        }
      },
      [
        readOnlyView,
        abortControllerRef,
        approvalQueue,
        workflowExpansion,
        busy,
        copyCurrentSelection,
        draftValue,
        effortSelection,
        filteredEffortOptions,
        filteredModeOptions,
        filteredModelOptions,
        filteredSlashCommands,
        handleFileMentionKey,
        inputHistoryActive,
        messages,
        modelSelection,
        modeSelection,
        onExit,
        pasteClipboardImage,
        recallNextInput,
        recallPreviousInput,
        selection,
        setApprovalQueue,
        setDraftAttachments,
        setDraftValue,
        setEffortSelection,
        setModelSelection,
        setModeSelection,
        setSelection,
        setSlashSelection,
        setStatus,
        slashSelection,
        submitValue,
        switchMode,
        toggleSidebar,
        toggleSidebarSection,
        keymap, preferences, editorRef, transcriptSearch, v508,
      ],
    ),
  );
}

function consumeKey(key: KeyEvent): void {
  key.preventDefault();
  key.stopPropagation();
}
