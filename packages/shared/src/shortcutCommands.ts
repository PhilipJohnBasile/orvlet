/* eslint-disable max-lines -- the command table is one list; rows add entries here */
import {
  TRANSCRIPT_SELECTION_SHORTCUT_DEFINITIONS,
  type TranscriptSelectionShortcutCommandId,
} from "./shortcutTranscriptSelection.js";
/**
 * Shortcut Command Table with Shared Serialized Formats — The single source of data for the entire repository.
 *
 * Design constraints:
 * - This file contains only pure data + functionality and does not depend on DOM / Electron, so renderer / main / services can share it;
 * - Serialized strings use the same format for settings.json persistence; renderer-compatible with Electron menu accelerators and propagation;
 * - Shortcut knowledge is only allowed to accumulate here; consumers (useAppKeyboard, Setup pages, menus) cannot discover keyboards themselves.
 */

/** Distribution channels for shortcut commands: window = renderer keyboard distribution (consistent across the three ends); menu = desktop application menu accelerator. */
export type ShortcutChannel = "window" | "menu";

/** Settable shortcut command IDs, each matching an entry in SHORTCUT_COMMANDS. */
export type ShortcutCommandId =
  | "toggleInterfaceMode"
  | "openOnboarding"
  | "openCommandCenter"
  | "openSettings"
  | "findInTask"
  | "toggleMarkdownView"
  | "quickOpenFile"
  | "toggleSidebar"
  | "switchTheme"
  | "toggleTerminal"
  | "toggleSidePane"
  | "previousConversation"
  | "nextConversation"
  | "navigateBack"
  | "navigateForward"
  | "openModelMenu"
  | "cycleSessionMode"
  | "cycleThoughtLevel"
  | "cycleModelForward"
  | "cycleModelBackward"
  | "newTask"
  | "openWorkspace"
  | "closeActiveContext"
  | "zoomIn"
  | "zoomOut"
  | "resetZoom"
  | "composerSend"
  | "composerInsertNewline"
  | "newTemporaryTask"
  | GoToTaskShortcutCommandId
  | "nextAttentionTask"
  | "approvePendingRequest"
  | "denyPendingRequest"
  | "reopenClosedTask"
  | "undoAppAction"
  | "redoAppAction"
  | "openAgentManager"
  | "openStudio"
  | "openNotificationCenter"
  | "openAttentionSwitcher"
  | "openCheckpoints"
  | "openChangesPanel"
  | "reopenClosedSidePaneTab"
  | "findNext"
  | "findPrevious"
  | "showKeyboardShortcuts"
  | SplitViewShortcutCommandId
  | "newWindow"
  | TaskQuickActionShortcutCommandId
  | "composerSendInBackground"
  | "composerSteer"
  | "composerQueueFollowup"
  | "composerInterruptSend"
  | "composerOpenExternalEditor"
  | "composerClearDraft"
  | "composerSearchPromptHistory"
  | "composerPastePlainText"
  | "composerStashDraft"
  | "cycleAppearanceMode"
  | "copyTaskLink"
  | "triageProblem"
  | "copyPullRequestLink"
  | "copyPullRequestNumber"
  | "focusNextArea"
  | "focusPreviousArea"
  | "composerOpenPermissionModeMenu"
  | "composerOpenModelMenu"
  | "composerOpenEffortMenu"
  | "composerOpenWorktreePicker"
  | "composerOpenBaseBranchPicker"
  | "composerToggleShellMode"
  | "restoreClearedDraft"
  | "cycleTranscriptView"
  | "toggleVoiceMode"
  | SidePaneKeyboardShortcutCommandId
  | TranscriptSelectionShortcutCommandId
  | DictationShortcutCommandId;

/** Side pane groups and tabs by keyboard (specs/side-pane-layout.md, "Keyboard arrangement", row 2120). */
export type SidePaneKeyboardShortcutCommandId =
  | "cycleSidePaneGroupForward"
  | "cycleSidePaneGroupBackward"
  | "moveSidePaneTabLeft"
  | "moveSidePaneTabRight";

export const SIDE_PANE_KEYBOARD_SHORTCUT_COMMAND_IDS: readonly SidePaneKeyboardShortcutCommandId[] = [
  "cycleSidePaneGroupForward",
  "cycleSidePaneGroupBackward",
  "moveSidePaneTabLeft",
  "moveSidePaneTabRight",
];

/** Voice input (specs/voice-input.md): dispatched by the dictation controller on keydown and keyup. */
export type DictationShortcutCommandId = "toggleDictation" | "pushToTalkDictation";

export const DICTATION_SHORTCUT_COMMAND_IDS: readonly DictationShortcutCommandId[] = [
  "toggleDictation",
  "pushToTalkDictation",
];

/** specs/task-quick-actions.md: unread, recent tasks, prompt jumps, fork and pull request. */
export type TaskQuickActionShortcutCommandId =
  | "clearAllUnread"
  | "nextRecentTask"
  | "previousRecentTask"
  | "jumpToPreviousPrompt"
  | "jumpToNextPrompt"
  | "forkSession"
  | "openSessionPullRequest"
  | "task.regenerateTitle";

/** View ▸ Split View (specs/desktop-windows.md): commands of the focused window's split workbench. */
export type SplitViewShortcutCommandId =
  | "splitNewSessionRight"
  | "splitNewSessionBelow"
  | "focusNextSplitPane"
  | "focusPreviousSplitPane"
  | "moveSplitPaneLeft"
  | "moveSplitPaneRight"
  | "moveSplitPaneUp"
  | "moveSplitPaneDown"
  | "toggleSplitPaneMaximized"
  | "closeSplitPane";

export const SPLIT_VIEW_SHORTCUT_COMMAND_IDS: readonly SplitViewShortcutCommandId[] = [
  "splitNewSessionRight",
  "splitNewSessionBelow",
  "focusNextSplitPane",
  "focusPreviousSplitPane",
  "moveSplitPaneLeft",
  "moveSplitPaneRight",
  "moveSplitPaneUp",
  "moveSplitPaneDown",
  "toggleSplitPaneMaximized",
  "closeSplitPane",
];

/** "Go to task N" (specs/keyboard-navigation.md): the Nth visible sidebar task row. */
export type GoToTaskShortcutCommandId =
  | "goToTask1"
  | "goToTask2"
  | "goToTask3"
  | "goToTask4"
  | "goToTask5"
  | "goToTask6"
  | "goToTask7"
  | "goToTask8"
  | "goToTask9";

export const GO_TO_TASK_SHORTCUT_COMMAND_IDS: readonly GoToTaskShortcutCommandId[] = [
  "goToTask1",
  "goToTask2",
  "goToTask3",
  "goToTask4",
  "goToTask5",
  "goToTask6",
  "goToTask7",
  "goToTask8",
  "goToTask9",
];

/** 1-based task position for a go-to-task command id, or null. */
export function goToTaskShortcutIndex(id: string): number | null {
  const index = (GO_TO_TASK_SHORTCUT_COMMAND_IDS as readonly string[]).indexOf(id);
  return index < 0 ? null : index + 1;
}

/**
 * Command action area: global = full distribution (useAppKeyboard / menu accelerator);
 * composer = consumed by Lexical keyboard behavior plugins while the chat input box is focused; everything else is distributed without awareness.
 * The Enter key can be saved in the table — its blast radius is limited to the input box.
 */
/** "composerStreaming": the composer while a reply streams and there is a draft (specs/conversation-actions.md). */
export type ShortcutScope = "global" | "composer" | "composerStreaming";

export interface ShortcutCommandEntry {
  readonly id: ShortcutCommandId;
  readonly channel: ShortcutChannel;
  /** Scope of activity; defaults to global. */
  readonly scope?: ShortcutScope;
  /** Defaults are linked, sorted by standard form; multiple lines represent multiple defaults (replacing the whole group). */
  readonly defaultBindings: readonly string[];
  /**
   * The window dispatcher ignores this command while focus is in a text field, the composer, a
   * terminal or a code editor, so the field keeps its own key (Cmd+Z text undo).
   */
  readonly skipInEditable?: boolean;
}

/**
 * Command table: the single source of truth for shortcut commands.
 * Note: navigateBack/navigateForward are history back/forward; previousConversation/nextConversation
 * are "the previous task"/"the next task" (early prototypes mixed the two; this table is canonical).
 */
export const SHORTCUT_COMMANDS: readonly ShortcutCommandEntry[] = [
  {
    id: "openCommandCenter",
    channel: "window",
    defaultBindings: ["CmdOrCtrl+Shift+p"],
  },
  // Open the settings page: mac ⌘, / win·linux Ctrl+, (system convention, e.g. macOS Settings…, VSCode)
  { id: "openSettings", channel: "window", defaultBindings: ["CmdOrCtrl+,"] },
  { id: "findInTask", channel: "window", defaultBindings: ["CmdOrCtrl+f"] },
  // Row 2497: Rendered/Raw for the open Markdown file in the preview pane (specs/file-editor.md).
  { id: "toggleMarkdownView", channel: "window", defaultBindings: ["CmdOrCtrl+Alt+r"] },
  // Row 2688: Open file (quick open finder), pre-filled from the selected text (specs/quick-open-file-finder.md).
  { id: "quickOpenFile", channel: "window", defaultBindings: ["CmdOrCtrl+p"] },
  // Edit ▸ Find ▸ Find Next / Find Previous (specs/native-desktop-edges.md). No cross-platform
  // default: Ctrl+G is the file viewer's Go to Line off Apple. macOS gets ⌘G / ⇧⌘G as menu
  // accelerators (MACOS_MENU_DEFAULT_BINDINGS) unless the user binds the command.
  { id: "findNext", channel: "window", defaultBindings: [] },
  { id: "findPrevious", channel: "window", defaultBindings: [] },
  { id: "toggleSidebar", channel: "window", defaultBindings: ["CmdOrCtrl+b"] },
  { id: "switchTheme", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+l"] },
  { id: "toggleTerminal", channel: "window", defaultBindings: ["CmdOrCtrl+j"] },
  { id: "toggleSidePane", channel: "window", defaultBindings: ["CmdOrCtrl+Alt+b"] },
  { id: "previousConversation", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+["] },
  { id: "nextConversation", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+]"] },
  { id: "navigateBack", channel: "window", defaultBindings: ["CmdOrCtrl+["] },
  { id: "navigateForward", channel: "window", defaultBindings: ["CmdOrCtrl+]"] },
  // composer toolbar movement (originally a fixed hotkey): displays Ctrl and modifier (on mac, also Ctrl,
  // In line with the old matchesCtrlShortcut wording, consumption is captured and monitored by the tool window according to the entry table.
  { id: "openModelMenu", channel: "window", defaultBindings: ["Ctrl+m"] },
  { id: "cycleSessionMode", channel: "window", defaultBindings: ["Ctrl+Shift+m"] },
  { id: "cycleThoughtLevel", channel: "window", defaultBindings: ["Ctrl+t"] },
  // specs/scoped-models.md: the cycle list. ⌃P (Pi's key) is the text system's previous-line key in
  // the composer and Ctrl+P is Print (reserved) off Apple, so forward is ⌃. and backward has no default.
  { id: "cycleModelForward", channel: "window", defaultBindings: ["Ctrl+."] },
  { id: "cycleModelBackward", channel: "window", defaultBindings: [] },
  { id: "newTask", channel: "menu", defaultBindings: ["CmdOrCtrl+n"] },
  { id: "openWorkspace", channel: "menu", defaultBindings: ["CmdOrCtrl+o"] },
  { id: "closeActiveContext", channel: "menu", defaultBindings: ["CmdOrCtrl+w"] },
  { id: "zoomIn", channel: "menu", defaultBindings: ["CmdOrCtrl+="] },
  { id: "zoomOut", channel: "menu", defaultBindings: ["CmdOrCtrl+-"] },
  { id: "resetZoom", channel: "menu", defaultBindings: ["CmdOrCtrl+0"] },
  // composer activity scope: consumed additionally by the input box's Lexical, not routed through useAppKeyboard / the menu.
  // channel is only a type marker (renderer process behavior), used by the distributor to identify its scope.
  { id: "composerSend", channel: "window", scope: "composer", defaultBindings: ["Enter"] },
  {
    id: "composerInsertNewline",
    channel: "window",
    scope: "composer",
    defaultBindings: ["Shift+Enter"],
  },
  // specs/temporary-chat.md: also a File menu item that runs this window command.
  { id: "newTemporaryTask", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+n"] },
  // specs/keyboard-navigation.md. ⌘1–⌘9 (Ctrl+1–9 off Apple) are distinct from the ⌃⌥1–9
  // environment action slots, which require Ctrl+Alt.
  ...GO_TO_TASK_SHORTCUT_COMMAND_IDS.map(
    (id, index): ShortcutCommandEntry => ({
      id,
      channel: "window",
      defaultBindings: [`CmdOrCtrl+${index + 1}`],
    }),
  ),
  // ⌥⌘A (Codex's shortcut, ledger row 1846) and the earlier ⇧⌘A both open the next task needing attention.
  { id: "nextAttentionTask", channel: "window", defaultBindings: ["CmdOrCtrl+Alt+a", "CmdOrCtrl+Shift+a"] },
  // Answer the permission panel of the open task: Approve once / Deny once, never Full access.
  { id: "approvePendingRequest", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+y"] },
  { id: "denyPendingRequest", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+x"] },
  // specs/sidebar-organization.md: unarchive and open the task most recently archived in this window.
  { id: "reopenClosedTask", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+t"] },
  // specs/side-panel-overview.md: reopen the side panel tab closed most recently in this workspace.
  { id: "reopenClosedSidePaneTab", channel: "window", defaultBindings: ["CmdOrCtrl+Alt+Shift+t"] },
  // specs/app-ui-refresh-2026-10.md §4: undo / redo the last app-level action (archive, pin, move).
  // Ignored while a text field, the composer, a terminal or a code editor has focus.
  { id: "undoAppAction", channel: "window", defaultBindings: ["CmdOrCtrl+z"], skipInEditable: true },
  { id: "redoAppAction", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+z"], skipInEditable: true },
  // specs/agent-manager.md: also Window → Agent Manager in the native menu.
  { id: "openAgentManager", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+e"] },
  // specs/studio.md: the Studio surface for making models.
  { id: "openStudio", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+s"] },
  // Notification center of this window (specs/notification-center.md); also Window ▸ Notifications.
  { id: "openNotificationCenter", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+k"] },
  // specs/attention-switcher.md (row 2045): Cmd/Ctrl+K opens the attention palette; the command center is Cmd/Ctrl+Shift+P.
  { id: "openAttentionSwitcher", channel: "window", defaultBindings: ["CmdOrCtrl+k"] },
  // Checkpoint tree of the open task (specs/checkpoints.md).
  { id: "openCheckpoints", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+h"] },
  // Show the Changes (git review) panel; never hides it (specs/keyboard-navigation.md).
  { id: "openChangesPanel", channel: "window", defaultBindings: ["CmdOrCtrl+Alt+d"] },
  // Help ▸ Keyboard Shortcuts: the cheat sheet generated from this table.
  { id: "showKeyboardShortcuts", channel: "window", defaultBindings: ["CmdOrCtrl+/"] },
  { id: "toggleInterfaceMode", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+u"] },
  { id: "openOnboarding", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+o"] },
  // View ▸ Split View and File ▸ New Window (specs/desktop-windows.md). No cross-platform default:
  // ⌃⌘\, ⌃⌘-, ⌃], ⌃[ and ⌃⌘W collapse onto Zoom Out, Close and Back/Forward off Apple, and ⇧⌘N is New
  // Temporary Chat. macOS gets them as menu accelerators (MACOS_MENU_DEFAULT_BINDINGS).
  ...SPLIT_VIEW_SHORTCUT_COMMAND_IDS.map(
    (id): ShortcutCommandEntry => ({ id, channel: "window", defaultBindings: [] }),
  ),
  { id: "newWindow", channel: "menu", defaultBindings: [] },
  // specs/task-quick-actions.md. Bare Tab / Escape stay reserved; these always carry a modifier.
  { id: "clearAllUnread", channel: "window", defaultBindings: ["Shift+Escape"] },
  { id: "nextRecentTask", channel: "window", defaultBindings: ["Ctrl+Tab"] },
  { id: "previousRecentTask", channel: "window", defaultBindings: ["Ctrl+Shift+Tab"] },
  { id: "jumpToPreviousPrompt", channel: "window", defaultBindings: ["CmdOrCtrl+Alt+ArrowUp"] },
  { id: "jumpToNextPrompt", channel: "window", defaultBindings: ["CmdOrCtrl+Alt+ArrowDown"] },
  // No default off Apple: Ctrl+Alt+O / Ctrl+Alt+G are AltGr+O / AltGr+G, which type letters on
  // several layouts. macOS gets ⌥⌘O / ⌥⌘G as File menu accelerators (MACOS_MENU_DEFAULT_BINDINGS).
  { id: "forkSession", channel: "window", defaultBindings: [] },
  { id: "openSessionPullRequest", channel: "window", defaultBindings: [] },
  { id: "task.regenerateTitle", channel: "window", defaultBindings: [] },
  // specs/transcript-views.md: Normal → Verbose → Summary for the open task.
  { id: "cycleTranscriptView", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+d"] },
  // Voice input (specs/voice-input.md). Not handled by useAppKeyboard: the dictation controller
  // listens to keydown and keyup (push-to-talk stops on release). ⇧⌘. / ⇧⌘, are unused elsewhere.
  { id: "toggleDictation", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+."] },
  { id: "pushToTalkDictation", channel: "window", defaultBindings: ["CmdOrCtrl+Shift+,"] },
  // Voice mode for the focused task (specs/voice-conversation.md, "Entry points"); the same keys as the
  // optional system-wide shortcut, which Main registers only when the user turns it on.
  { id: "toggleVoiceMode", channel: "window", defaultBindings: ["CmdOrCtrl+Alt+;"] },
  // New-task composer only: start the task without opening it. Send wins when both match.
  {
    id: "composerSendInBackground",
    channel: "window",
    scope: "composer",
    defaultBindings: ["CmdOrCtrl+Enter"],
  },
  // Send options while a reply streams (specs/conversation-actions.md "Streaming send options"; coordinator
  // default, rebindable): Enter steers the running turn, ⌘Enter queues the draft as a follow-up, ⇧⌘Enter
  // interrupts and sends. A scope of their own: these keys mean Send / background send when the agent is idle.
  { id: "composerSteer", channel: "window", scope: "composerStreaming", defaultBindings: ["Enter"] },
  { id: "composerQueueFollowup", channel: "window", scope: "composerStreaming", defaultBindings: ["CmdOrCtrl+Enter"] },
  { id: "composerInterruptSend", channel: "window", scope: "composerStreaming", defaultBindings: ["CmdOrCtrl+Shift+Enter"] },
  // specs/external-editor.md: ⌃G on every platform (Pi's key); the file viewer's Ctrl+G is viewer-scoped.
  {
    id: "composerOpenExternalEditor",
    channel: "window",
    scope: "composer",
    defaultBindings: ["Ctrl+g"],
  },
  // specs/composer-v508-draft-history-quote-paste.md. ⌃C clears the draft into the cleared-draft slot
  // (off Apple only without a text selection, so copying still works); ⌃R searches prompt history;
  // ⇧⌘V pastes plain text.
  { id: "composerClearDraft", channel: "window", scope: "composer", defaultBindings: ["Ctrl+c"] },
  { id: "composerSearchPromptHistory", channel: "window", scope: "composer", defaultBindings: ["Ctrl+r"] },
  { id: "composerPastePlainText", channel: "window", scope: "composer", defaultBindings: ["CmdOrCtrl+Shift+v"] },
  // Row 3137: stash the draft; in an empty composer bring a stash back (a menu when there are several).
  { id: "composerStashDraft", channel: "window", scope: "composer", defaultBindings: ["Ctrl+Shift+y"] },
  // Row 3148: System, Light, Dark in turn.
  { id: "cycleAppearanceMode", channel: "window", defaultBindings: ["CmdOrCtrl+Alt+Shift+m"] },
  // Row 3147: copy the open task's link, its pull request's link, or the pull request's #number.
  { id: "copyTaskLink", channel: "window", defaultBindings: ["CmdOrCtrl+Alt+l"] },
  // Row 3170: Help > Troubleshooting > Triage a problem opens a project-less task seeded with the triage playbook.
  { id: "triageProblem", channel: "window", defaultBindings: [] },
  { id: "copyPullRequestLink", channel: "window", defaultBindings: [] },
  { id: "copyPullRequestNumber", channel: "window", defaultBindings: ["CmdOrCtrl+Alt+Shift+l"] },
  // Row 3146: F6 and Shift+F6 cycle keyboard focus through the workspace areas.
  { id: "focusNextArea", channel: "window", defaultBindings: ["F6"] },
  { id: "focusPreviousArea", channel: "window", defaultBindings: ["Shift+F6"] },
  // Side pane groups and tabs (specs/side-pane-layout.md, "Keyboard arrangement"). Rebindable like every
  // window command; the moves act only while a side pane tab has focus, so Alt+Shift+Arrow keeps selecting
  // words in text fields.
  { id: "cycleSidePaneGroupForward", channel: "window", defaultBindings: ["Ctrl+F6"] },
  { id: "cycleSidePaneGroupBackward", channel: "window", defaultBindings: ["Ctrl+Shift+F6"] },
  { id: "moveSidePaneTabLeft", channel: "window", defaultBindings: ["Alt+Shift+ArrowLeft"] },
  { id: "moveSidePaneTabRight", channel: "window", defaultBindings: ["Alt+Shift+ArrowRight"] },
  ...TRANSCRIPT_SELECTION_SHORTCUT_DEFINITIONS,
  // specs/keyboard-navigation.md "Menus: number keys" (row 1940): open the permission mode, model and effort
  // menus from the composer. Composer-scoped, so ⇧⌘E keeps opening Agent Manager outside the composer.
  { id: "composerOpenPermissionModeMenu", channel: "window", scope: "composer", defaultBindings: ["CmdOrCtrl+Shift+m"] },
  { id: "composerOpenModelMenu", channel: "window", scope: "composer", defaultBindings: ["CmdOrCtrl+Shift+i"] },
  { id: "composerOpenEffortMenu", channel: "window", scope: "composer", defaultBindings: ["CmdOrCtrl+Shift+e"] },
  // Row 2698 (specs/composer-shortcuts-row2698.md): composer-scoped; Ctrl+Shift keeps clear of the global Cmd/Ctrl+Shift keys.
  { id: "composerOpenWorktreePicker", channel: "window", scope: "composer", defaultBindings: ["Ctrl+Shift+w"] },
  { id: "composerOpenBaseBranchPicker", channel: "window", scope: "composer", defaultBindings: ["Ctrl+Shift+b"] },
  { id: "composerToggleShellMode", channel: "window", scope: "composer", defaultBindings: ["Ctrl+Shift+s"] },
  // Edit ▸ Restore Cleared Draft: the focused task's composer; no default key (⬆ in an empty composer).
  { id: "restoreClearedDraft", channel: "window", defaultBindings: [] },
];

/** Send in background when the send key itself is ⌘Enter / Ctrl+Enter (specs/task-quick-actions.md §9). */
export const COMPOSER_SEND_IN_BACKGROUND_WITH_MODIFIED_SEND = "CmdOrCtrl+Shift+Enter";

/**
 * macOS-only menu accelerators for commands without a cross-platform default (Edit ▸ Find).
 * They apply while the user has not bound the command and no other command uses the key.
 */
export const MACOS_MENU_DEFAULT_BINDINGS: Readonly<Partial<Record<ShortcutCommandId, string>>> = {
  findNext: "CmdOrCtrl+g",
  findPrevious: "CmdOrCtrl+Shift+g",
  // View ▸ Split View and File ▸ New Window (specs/desktop-windows.md).
  splitNewSessionRight: "CmdOrCtrl+Ctrl+\\",
  splitNewSessionBelow: "CmdOrCtrl+Ctrl+-",
  focusNextSplitPane: "Ctrl+]",
  focusPreviousSplitPane: "Ctrl+[",
  closeSplitPane: "CmdOrCtrl+Ctrl+w",
  newWindow: "CmdOrCtrl+Alt+n",
  // File ▸ Fork Session / Open Session Pull Request (specs/task-quick-actions.md §8).
  forkSession: "CmdOrCtrl+Alt+o",
  openSessionPullRequest: "CmdOrCtrl+Alt+g",
};

/** The macOS menu accelerator of `commandId`, or null when it is overridden or taken. */
export function resolveMacosMenuDefaultBinding(
  commandId: ShortcutCommandId,
  overrides: Readonly<Record<string, readonly string[]>> | undefined,
): string | null {
  const binding = MACOS_MENU_DEFAULT_BINDINGS[commandId];
  if (!binding || overrides?.[commandId] !== undefined) return null;
  const takenByOverride = Object.entries(overrides ?? {}).some(
    ([id, bindings]) => id !== commandId && bindings.includes(binding),
  );
  const takenByDefault = SHORTCUT_COMMANDS.some(
    (entry) =>
      entry.id !== commandId &&
      overrides?.[entry.id] === undefined &&
      entry.defaultBindings.includes(binding),
  );
  return takenByOverride || takenByDefault ? null : binding;
}

/**
 * Runtime check for a window shortcut command id arriving over IPC from a native menu item.
 * Composer-scoped commands are excluded: they only make sense with keyboard focus in the composer.
 */
export function isWindowShortcutCommandId(value: unknown): value is ShortcutCommandId {
  return (
    typeof value === "string" &&
    SHORTCUT_COMMANDS.some(
      (entry) => entry.id === value && entry.channel === "window" && entry.scope !== "composer",
    )
  );
}

/** Get the default binding by command ID; unknown commands return an empty array (the entry table resolves; unknown commands are ignored). */
export function getDefaultShortcutBindings(id: string): readonly string[] {
  return SHORTCUT_COMMANDS.find((entry) => entry.id === id)?.defaultBindings ?? [];
}

// ============================================================================
// Binding format (Electron accelerator-compatible group)
// ============================================================================

/** Connecting after analysis: four repair keys switch + standardized key names. */
export interface ParsedShortcutBinding {
  cmdOrCtrl: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  altGr: boolean;
  /** Standardized Key Name: Small Writing / The numbers / The symbolic character (= - [ ] , . / ; ' ` \)/ The name key ( F1..F12, ArrowUp…). */
  key: string;
}

/** Fixed order of the repair key during sequencing. */
const MODIFIER_ORDER = [
  ["CmdOrCtrl", "cmdOrCtrl"],
  ["Ctrl", "ctrl"],
  ["Alt", "alt"],
  ["Shift", "shift"],
  ["AltGr", "altGr"],
] as const satisfies ReadonlyArray<readonly [string, keyof ParsedShortcutBinding]>;

/** The menu is compatible with the other name: Plus/Equal → "=", Minus → "-". */
const KEY_ALIASES: Readonly<Record<string, string>> = {
  Plus: "=",
  Equal: "=",
  Minus: "-",
};

/** Single Character Keys: Lowercase Letters, Numbers, and Symbols. Capital Letters are not legal (recorded)/A series of unified writing). */
const SINGLE_CHAR_KEY = /^[a-z0-9[\]=\-,./;'\\`]$/;

/** Name key white list (sized and small writing sensitive). Enter of composer Use of the action field command. */
const NAMED_KEYS: ReadonlySet<string> = new Set([
  ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Delete",
  "Insert",
  "Enter",
  // Only with a modifier as global bindings: bare Tab / Escape are reserved (specs/task-quick-actions.md).
  "Tab",
  "Escape",
]);

/** Key Name Standardization: Legally Return Standardized Key Name, Illegally Return null. */
export function normalizeShortcutKey(rawKey: string): string | null {
  const aliased = KEY_ALIASES[rawKey] ?? rawKey;
  if (SINGLE_CHAR_KEY.test(aliased)) {
    return aliased;
  }
  return NAMED_KEYS.has(aliased) ? aliased : null;
}

/**
 * Interesting point: The repair key order is not sensitive ("Shift+CmdOrCtrl+p" can be analyzed;
 * Strict point: Key name must be standard form (big-writing letters, naked) "+", The unknown name key is illegal, and repeated modification key is illegal.
 */
export function parseShortcutBinding(binding: string): ParsedShortcutBinding | null {
  const tokens = binding.split("+");
  // The end must be the key;"+" It is not a legal key (for use) "=" or other name Plus), split produced empty token That is illegal.
  const keyToken = tokens[tokens.length - 1];
  if (keyToken === undefined || keyToken === "") {
    return null;
  }

  const parsed: ParsedShortcutBinding = {
    cmdOrCtrl: false,
    ctrl: false,
    alt: false,
    shift: false,
    altGr: false,
    key: "",
  };

  for (const token of tokens.slice(0, -1)) {
    const modifier = MODIFIER_ORDER.find(([name]) => name === token);
    if (!modifier || parsed[modifier[1]]) {
      // The unknown key (including Meta/Command Wait Electron Repeat or repeated repair key is illegal.
      return null;
    }
    parsed[modifier[1]] = true;
  }

  const key = normalizeShortcutKey(keyToken);
  if (key === null) {
    return null;
  }
  parsed.key = key;
  return parsed;
}

/** Set up to a standard form (reform key in a fixed order) + Regular key name; any part of the illegal return null. */
export function serializeShortcutBinding(parsed: ParsedShortcutBinding): string | null {
  const key = normalizeShortcutKey(parsed.key);
  if (key === null) {
    return null;
  }

  const parts: string[] = [];
  for (const [name, field] of MODIFIER_ORDER) {
    if (parsed[field]) {
      parts.push(name);
    }
  }
  parts.push(key);
  return parts.join("+");
}

/** The form of legal regulation ( parse after again serialize consistent with the original). */
export function isValidShortcutBinding(binding: string): boolean {
  const parsed = parseShortcutBinding(binding);
  return parsed !== null && serializeShortcutBinding(parsed) === binding;
}

export { TRANSCRIPT_SELECTION_SHORTCUT_COMMAND_IDS, type TranscriptSelectionShortcutCommandId } from "./shortcutTranscriptSelection.js";
