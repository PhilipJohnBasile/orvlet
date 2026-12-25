// Keyboard-driven transcript selection commands (specs/keyboard-navigation.md, "Transcript selection", row 2416).
// Control+Option on every platform, so text fields keep their own motions.

export type TranscriptSelectionShortcutCommandId =
  | "transcriptSelectionToggle"
  | "transcriptSelectionExtend"
  | "transcriptWordBack"
  | "transcriptWordForward"
  | "transcriptLineUp"
  | "transcriptLineDown"
  | "transcriptLineStart"
  | "transcriptLineEnd"
  | "transcriptPageUp"
  | "transcriptPageDown";

const DEFAULTS: ReadonlyArray<readonly [TranscriptSelectionShortcutCommandId, string]> = [
  ["transcriptSelectionToggle", "Ctrl+Alt+t"],
  ["transcriptSelectionExtend", "Ctrl+Alt+e"],
  ["transcriptWordBack", "Ctrl+Alt+ArrowLeft"],
  ["transcriptWordForward", "Ctrl+Alt+ArrowRight"],
  ["transcriptLineUp", "Ctrl+Alt+Shift+ArrowUp"],
  ["transcriptLineDown", "Ctrl+Alt+Shift+ArrowDown"],
  ["transcriptLineStart", "Ctrl+Alt+Home"],
  ["transcriptLineEnd", "Ctrl+Alt+End"],
  ["transcriptPageUp", "Ctrl+Alt+PageUp"],
  ["transcriptPageDown", "Ctrl+Alt+PageDown"],
];

export const TRANSCRIPT_SELECTION_SHORTCUT_COMMAND_IDS: readonly TranscriptSelectionShortcutCommandId[] = DEFAULTS.map(([id]) => id);

export const TRANSCRIPT_SELECTION_SHORTCUT_DEFINITIONS = DEFAULTS.map(([id, binding]) => ({
  id,
  channel: "window" as const,
  defaultBindings: [binding],
}));
