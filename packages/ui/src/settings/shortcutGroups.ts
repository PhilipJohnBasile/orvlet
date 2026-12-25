// Settings → Keyboard Shortcuts: display groups for the command table (presentation only; the
// command table in @orvlet/shared stays the single source of commands and bindings).
import {
  DICTATION_SHORTCUT_COMMAND_IDS,
  SIDE_PANE_KEYBOARD_SHORTCUT_COMMAND_IDS,
  SPLIT_VIEW_SHORTCUT_COMMAND_IDS,
  type ShortcutCommandId,
} from "@orvlet/shared";

export type ShortcutGroupId = "app" | "tasks" | "navigation" | "composer" | "approvals" | "view" | "voice";

export const SHORTCUT_GROUPS: readonly { id: ShortcutGroupId; label: string }[] = [
  { id: "app", label: "App and windows" },
  { id: "tasks", label: "Tasks and models" },
  { id: "navigation", label: "Navigation" },
  { id: "composer", label: "Composer" },
  { id: "approvals", label: "Approvals and attention" },
  { id: "view", label: "View and find" },
  { id: "voice", label: "Voice" },
];

const EXPLICIT: Partial<Record<string, ShortcutGroupId>> = {
  newTask: "tasks",
  newTemporaryTask: "tasks",
  forkSession: "tasks",
  openSessionPullRequest: "tasks",
  "task.regenerateTitle": "tasks",
  focusNextArea: "navigation",
  focusPreviousArea: "navigation",
  cycleAppearanceMode: "view",
  copyTaskLink: "tasks",
  triageProblem: "tasks",
  copyPullRequestNumber: "tasks",
  copyPullRequestLink: "tasks",
  openCheckpoints: "tasks",
  clearAllUnread: "tasks",
  cycleSessionMode: "tasks",
  cycleThoughtLevel: "tasks",
  cycleModelForward: "tasks",
  cycleModelBackward: "tasks",
  openModelMenu: "tasks",
  composerOpenPermissionModeMenu: "tasks",
  composerOpenModelMenu: "tasks",
  composerOpenEffortMenu: "tasks",
  composerOpenWorktreePicker: "tasks",
  composerOpenBaseBranchPicker: "tasks",
  composerToggleShellMode: "tasks",
  previousConversation: "navigation",
  nextConversation: "navigation",
  navigateBack: "navigation",
  navigateForward: "navigation",
  nextRecentTask: "navigation",
  previousRecentTask: "navigation",
  jumpToPreviousPrompt: "navigation",
  jumpToNextPrompt: "navigation",
  reopenClosedTask: "navigation",
  undoAppAction: "tasks",
  redoAppAction: "tasks",
  approvePendingRequest: "approvals",
  denyPendingRequest: "approvals",
  nextAttentionTask: "approvals",
  openNotificationCenter: "approvals",
  openAttentionSwitcher: "approvals",
  toggleSidebar: "view",
  toggleTerminal: "view",
  toggleSidePane: "view",
  openChangesPanel: "view",
  reopenClosedSidePaneTab: "view",
  switchTheme: "view",
  zoomIn: "view",
  zoomOut: "view",
  resetZoom: "view",
  cycleTranscriptView: "view",
  transcriptSelectionToggle: "view",
  transcriptSelectionExtend: "view",
  transcriptWordBack: "view",
  transcriptWordForward: "view",
  transcriptLineUp: "view",
  transcriptLineDown: "view",
  transcriptLineStart: "view",
  transcriptLineEnd: "view",
  transcriptPageUp: "view",
  transcriptPageDown: "view",
  findInTask: "view",
  toggleMarkdownView: "view",
  quickOpenFile: "navigation",
  findNext: "view",
  findPrevious: "view",
  toggleVoiceMode: "voice",
};

/** The display group of a command. Unknown commands fall back to App and windows. Pure. */
export function shortcutGroupOf(id: ShortcutCommandId): ShortcutGroupId {
  const explicit = EXPLICIT[id];
  if (explicit) return explicit;
  if (id.startsWith("composer")) return "composer";
  if (id.startsWith("goToTask")) return "navigation";
  if ((SPLIT_VIEW_SHORTCUT_COMMAND_IDS as readonly string[]).includes(id)) return "view";
  if ((SIDE_PANE_KEYBOARD_SHORTCUT_COMMAND_IDS as readonly string[]).includes(id)) return "view";
  if ((DICTATION_SHORTCUT_COMMAND_IDS as readonly string[]).includes(id)) return "voice";
  return "app";
}

/** Groups entries in display order, keeping the command table's order inside a group; empty groups are dropped. Pure. */
export function groupShortcutEntries<T extends { id: ShortcutCommandId }>(
  entries: readonly T[],
): { id: ShortcutGroupId; label: string; entries: T[] }[] {
  return SHORTCUT_GROUPS.map((group) => ({
    ...group,
    entries: entries.filter((entry) => shortcutGroupOf(entry.id) === group.id),
  })).filter((group) => group.entries.length > 0);
}
