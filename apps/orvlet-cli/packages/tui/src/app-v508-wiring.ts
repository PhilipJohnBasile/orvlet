// Connects specs/tui-v508-terminal-additions.md to the app: the controllers, the keyboard controls,
// the view props and the submit wrapper (records sent prompts and empties the cleared-draft slot).
import React, { useCallback, useMemo } from "react";
import type { TuiLeaderAction } from "./app-leader.js";
import type { DraftAttachment, SubmitValueOptions } from "./app-model.js";
import type { TuiPreferencesController } from "./app-preferences-controller.js";
import { useHistorySearch, useLeaderOverlay, type TuiClearedDraftSlot } from "./app-v508-controls.js";
import type { TuiV508KeyControls } from "./app-v508-keys.js";
import type { TuiV508View } from "./app-v508-panels.js";
import type { TuiWarningsController } from "./app-warnings-controller.js";
import type { TuiOptions } from "./types.js";
import {
  SIDEBAR_APIS_COLLAPSED_STATUS,
  SIDEBAR_APIS_EXPANDED_STATUS,
  SIDEBAR_FILES_COLLAPSED_STATUS,
  SIDEBAR_FILES_EXPANDED_STATUS,
  SIDEBAR_HIDDEN_STATUS,
  SIDEBAR_SHOWN_STATUS,
} from "./app-sidebar-shortcut.js";

export function useTuiV508Wiring(deps: {
  /** Created before the result handler, which empties it on /new, /resume and /fork. */
  clearedDraft: TuiClearedDraftSlot;
  options: TuiOptions;
  warnings: TuiWarningsController;
  prefs: TuiPreferencesController;
  draftRef: React.MutableRefObject<string>;
  draftAttachmentsRef: React.MutableRefObject<DraftAttachment[]>;
  nextAttachmentIdRef: React.MutableRefObject<number>;
  setDraftValue: (value: string) => void;
  setDraftAttachments: (attachments: DraftAttachment[]) => void;
  setInputCursorToEndVersion: React.Dispatch<React.SetStateAction<number>>;
  setStatus: (status: string) => void;
  submitValue: (value: string, options?: SubmitValueOptions) => Promise<void>;
  waitingForUser: boolean;
  /** A turn is running: the recent-models switcher waits for it (the same rule as typing /model). */
  busy: boolean;
  /** The agent's last response text, for the editor's commented context (row 1933). */
  getLastResponse: () => string | undefined;
  runs: {
    searchTranscript: () => void;
    copySelection: () => void;
    pasteImage: () => void;
    switchMode: () => void;
    toggleSidebar: () => boolean;
    toggleSidebarSection: (section: "modifiedFiles" | "apis") => boolean;
  };
}): {
  keyControls: TuiV508KeyControls;
  view: TuiV508View;
  submitValue: (value: string, options?: SubmitValueOptions) => Promise<void>;
} {
  const { prefs, setStatus } = deps;
  const depsRef = React.useRef(deps);
  depsRef.current = deps;
  const clearedDraft = deps.clearedDraft;
  const restoreDraft = useCallback((draft: { text: string; attachments: DraftAttachment[] }) => {
    const current = depsRef.current;
    current.draftRef.current = draft.text;
    current.setDraftValue(draft.text);
    current.setDraftAttachments(draft.attachments);
    current.setInputCursorToEndVersion((value) => value + 1);
  }, []);
  const historySearch = useHistorySearch({
    options: deps.options,
    getDraft: () => ({ text: depsRef.current.draftRef.current, attachments: depsRef.current.draftAttachmentsRef.current }),
    restoreDraft,
    nextAttachmentIdRef: deps.nextAttachmentIdRef,
    setStatus,
  });
  const toggleRaw = useCallback(() => {
    setStatus(
      depsRef.current.prefs.toggleRaw()
        ? "Raw scrollback on for this session: plain text, mouse capture off."
        : "Raw scrollback off for this session.",
    );
  }, [setStatus]);
  const editExternally = useCallback(() => {
    const current = depsRef.current;
    const edit = current.options.editDraftExternally;
    if (!edit) {
      setStatus("The external editor is not available in this terminal.");
      return;
    }
    const text = current.draftRef.current;
    const lastResponse = current.prefs.preferences.editorLastResponse ? current.getLastResponse() : undefined;
    setStatus("Editing the draft in your editor...");
    void edit({ text, ...(lastResponse ? { lastResponse } : {}) }).then(
      (result) => {
        if (result.status === "edited") {
          restoreDraft({ text: result.text, attachments: depsRef.current.draftAttachmentsRef.current });
          setStatus("Draft updated from your editor.");
        } else if (result.status === "unchanged") {
          setStatus("Editor closed; the draft is unchanged.");
        } else {
          setStatus(result.reason);
        }
      },
      (error: unknown) => setStatus(error instanceof Error ? error.message : String(error)),
    );
  }, [restoreDraft, setStatus]);
  const suspend = useCallback(() => {
    if (!depsRef.current.options.suspendTui?.()) setStatus("Suspending is not available in this terminal.");
  }, [setStatus]);
  const openRecentModels = useCallback(() => {
    const current = depsRef.current;
    if (current.busy) {
      setStatus("Wait for the turn to finish, or press Esc, before switching models.");
      return;
    }
    void current.submitValue("/model recent");
  }, [setStatus]);
  const runAction = useCallback(
    (action: TuiLeaderAction) => {
      const current = depsRef.current;
      switch (action) {
        case "searchHistory":
          historySearch.open();
          return;
        case "toggleRaw":
          toggleRaw();
          return;
        case "toggleVim":
          setStatus(current.prefs.toggleVim() ? "Vim mode on for this session." : "Vim mode off for this session.");
          return;
        case "clearDraft":
          clearedDraft.save({ text: current.draftRef.current, attachments: current.draftAttachmentsRef.current });
          restoreDraft({ text: "", attachments: [] });
          setStatus("Ready.");
          return;
        case "searchTranscript":
          current.runs.searchTranscript();
          return;
        case "copySelection":
          current.runs.copySelection();
          return;
        case "pasteImage":
          current.runs.pasteImage();
          return;
        case "switchMode":
          current.runs.switchMode();
          return;
        // The same statuses as the former Ctrl+X sidebar prefix.
        case "toggleSidebar":
          setStatus(current.runs.toggleSidebar() ? SIDEBAR_SHOWN_STATUS : SIDEBAR_HIDDEN_STATUS);
          return;
        case "toggleModifiedFiles":
          setStatus(current.runs.toggleSidebarSection("modifiedFiles") ? SIDEBAR_FILES_EXPANDED_STATUS : SIDEBAR_FILES_COLLAPSED_STATUS);
          return;
        case "toggleApis":
          setStatus(current.runs.toggleSidebarSection("apis") ? SIDEBAR_APIS_EXPANDED_STATUS : SIDEBAR_APIS_COLLAPSED_STATUS);
      }
    },
    [clearedDraft, historySearch, restoreDraft, setStatus, toggleRaw],
  );
  const leader = useLeaderOverlay({
    leader: prefs.preferences.leader,
    runAction,
    runCommand: (command) => void depsRef.current.submitValue(command),
    // The sidebar keys keep their old hint when they are bound as before.
    onOpen: (resolved) =>
      setStatus(
        resolved.bindings.some((binding) => binding.key === "b" && binding.target.kind === "action" && binding.target.action === "toggleSidebar")
          ? "Press B for sidebar, M for files, A for APIs, or another leader key; Esc closes."
          : `Leader ${resolved.keyText}: press a key; Esc closes.`,
      ),
  });
  const submitValue = useCallback(
    (value: string, options?: SubmitValueOptions) => {
      if (value.trim() === "/warnings") {
        depsRef.current.setDraftValue("");
        depsRef.current.warnings.open();
        return Promise.resolve();
      }
      clearedDraft.clear();
      historySearch.recordSent(value);
      return depsRef.current.submitValue(value, options);
    },
    [clearedDraft, historySearch],
  );
  const warnings = deps.warnings;
  const keyControls = useMemo<TuiV508KeyControls>(
    () => ({
      clearedDraft,
      historySearch,
      leader,
      warnings,
      toggleRaw,
      openRecentModels,
      suspend,
      editExternally,
      getDraftAttachments: () => depsRef.current.draftAttachmentsRef.current,
      restoreDraft,
    }),
    [clearedDraft, historySearch, leader, warnings, editExternally, openRecentModels, restoreDraft, suspend, toggleRaw],
  );
  const view: TuiV508View = {
    historySearch,
    leader,
    warnings,
    raw: prefs.preferences.rawScrollback,
    pet: prefs.preferences.pet,
    reducedMotion: prefs.preferences.reducedMotion,
    waitingForUser: deps.waitingForUser,
  };
  return { keyControls, view, submitValue };
}
