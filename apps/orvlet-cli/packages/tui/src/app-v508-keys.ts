// Keyboard routing for specs/tui-v508-terminal-additions.md. The main keyboard hook calls these at
// fixed points of its chain so the existing order (approvals, selections, Ctrl-C, transcript search)
// is unchanged.
import type { KeyEvent } from "@mbears/opentui-core";
import { isTuiLeaderKey } from "./app-leader.js";
import { keyMatchesAction, type TuiKeymap } from "./app-keymap.js";
import type { DraftAttachment } from "./app-model.js";
import type {
  TuiClearedDraftSlot,
  TuiHistorySearchController,
  TuiLeaderOverlayController,
} from "./app-v508-controls.js";
import type { TuiWarningsController } from "./app-warnings-controller.js";

export interface TuiV508KeyControls {
  clearedDraft: TuiClearedDraftSlot;
  historySearch: TuiHistorySearchController;
  leader: TuiLeaderOverlayController;
  /** The warnings viewer takes every key while open (specs/tui-warnings-viewer.md). */
  warnings: TuiWarningsController;
  toggleRaw: () => void;
  /** The recentModels key: opens the short list of recently used models (specs/tui-v537-cli-refresh.md). */
  openRecentModels: () => void;
  /** The suspend key: stops the UI and returns to the shell until `fg` (specs/tui-v537-cli-refresh.md). */
  suspend: () => void;
  /** The editExternally key: edits the draft in $VISUAL / $EDITOR (specs/tui-v537-cli-refresh.md). */
  editExternally: () => void;
  /** The latest draft attachments (the slot keeps them with the text). */
  getDraftAttachments: () => DraftAttachment[];
  /** Puts a restored draft into the composer. */
  restoreDraft: (draft: { text: string; attachments: DraftAttachment[] }) => void;
}

/** Saves the draft about to be cleared (Ctrl-C or the clearDraft key). */
export function saveClearedDraft(controls: TuiV508KeyControls | undefined, text: string): void {
  controls?.clearedDraft.save({ text, attachments: controls.getDraftAttachments() });
}

/** The open leader panel and the leader key, checked before the sidebar prefix. */
export function handleV508LeaderFirst(controls: TuiV508KeyControls | undefined, key: KeyEvent): boolean {
  if (!controls) return false;
  if (controls.leader.open) {
    if (key.ctrl && key.name === "c") return false;
    controls.leader.handleKey(key);
    return true;
  }
  if (isTuiLeaderKey(controls.leader.leader, key)) {
    controls.leader.openPanel();
    return true;
  }
  return false;
}

/** Open overlays take every key (after Ctrl-C handling). True when the key was used. */
export function handleV508OverlayKey(controls: TuiV508KeyControls | undefined, key: KeyEvent): boolean {
  if (!controls) return false;
  if (controls.leader.open) {
    controls.leader.handleKey(key);
    return true;
  }
  if (controls.historySearch.state) {
    controls.historySearch.handleKey(key);
    return true;
  }
  if (controls.warnings.viewer) {
    controls.warnings.handleKey(key);
    return true;
  }
  return false;
}

/** The leader, history-search and raw keys. True when the key was used. */
export function handleV508CommandKey(
  controls: TuiV508KeyControls | undefined,
  keymap: TuiKeymap,
  key: KeyEvent,
): boolean {
  if (!controls) return false;
  if (keyMatchesAction(keymap, "searchHistory", key)) {
    controls.historySearch.open();
    return true;
  }
  if (keyMatchesAction(keymap, "toggleRaw", key)) {
    controls.toggleRaw();
    return true;
  }
  if (keyMatchesAction(keymap, "editExternally", key)) {
    controls.editExternally();
    return true;
  }
  if (keyMatchesAction(keymap, "suspend", key)) {
    controls.suspend();
    return true;
  }
  if (keyMatchesAction(keymap, "recentModels", key)) {
    controls.openRecentModels();
    return true;
  }
  return false;
}

/** Up on an empty draft restores the cleared draft before input history. */
export function restoreClearedDraftOnUp(
  controls: TuiV508KeyControls | undefined,
  key: KeyEvent,
  draftValue: string,
  inputHistoryActive: boolean,
  setStatus: (status: string) => void,
): boolean {
  if (!controls || key.name !== "up" || draftValue.length > 0 || inputHistoryActive) return false;
  const draft = controls.clearedDraft.take();
  if (!draft) return false;
  controls.restoreDraft(draft);
  setStatus(
    draft.attachments.length > 0
      ? `Restored the cleared draft with ${draft.attachments.length} attachment${draft.attachments.length === 1 ? "" : "s"}.`
      : "Restored the cleared draft.",
  );
  return true;
}
