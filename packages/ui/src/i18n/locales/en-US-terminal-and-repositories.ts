/**
 * English strings of terminal search, background terminals, the external editor and repository
 * tools (specs/terminal-search.md, specs/persistent-terminals.md, specs/external-editor.md,
 * specs/repository-clone-and-discovery.md).
 */
const terminalAndRepositoryMessages: Record<string, string> = {
  "settings.shortcuts.command.composerOpenExternalEditor": "Edit Draft in External Editor",
  "settings.shortcuts.command.composerClearDraft": "Clear Draft (Restore with Up)",
  "settings.shortcuts.command.composerSearchPromptHistory": "Search Prompt History",
  "settings.shortcuts.command.composerPastePlainText": "Paste as Plain Text",
  "settings.shortcuts.command.cycleAppearanceMode": "Cycle System, Light and Dark",
  "settings.shortcuts.command.copyTaskLink": "Copy Task Link",
  "settings.shortcuts.command.triageProblem": "Triage a Problem with My Agent",
  "settings.shortcuts.command.copyPullRequestLink": "Copy Pull Request Link",
  "settings.shortcuts.command.copyPullRequestNumber": "Copy Pull Request Number",
  "settings.shortcuts.command.focusNextArea": "Focus Next Area",
  "settings.shortcuts.command.focusPreviousArea": "Focus Previous Area",
  "settings.shortcuts.command.composerStashDraft": "Stash Draft or Bring One Back",
  "settings.shortcuts.command.composerOpenPermissionModeMenu": "Open Permission Mode Menu (Composer)",
  "settings.shortcuts.command.composerOpenModelMenu": "Open Model Menu (Composer)",
  "settings.shortcuts.command.composerOpenEffortMenu": "Open Effort Menu (Composer)",
  "settings.shortcuts.command.composerOpenWorktreePicker": "Open Worktree Picker (Composer)",
  "settings.shortcuts.command.composerOpenBaseBranchPicker": "Open Base Branch Picker (Composer)",
  "settings.shortcuts.command.composerToggleShellMode": "Toggle Shell Mode (Composer)",
  "settings.shortcuts.command.restoreClearedDraft": "Restore Cleared Draft",
  "terminal.search.placeholder": "Find in terminal",
  "terminal.search.matchCase": "Match case",
  "terminal.search.regex": "Use regular expression",
  "terminal.search.previous": "Previous match",
  "terminal.search.next": "Next match",
  "terminal.search.close": "Close find",
  "terminal.search.noResults": "No results",
  "terminal.search.invalidRegex": "Invalid regular expression",
  "terminal.restored.exited": "[Process exited while Orvlet was closed]",
  "settings.terminal.backgroundGroup": "Background terminals",
  "settings.terminalKeepRunning": "Keep terminals running after quit",
  "settings.terminalKeepRunningDescription":
    "Terminal shells keep running in a background Orvlet process when you close the window or quit Orvlet, and reopen with their scrollback the next time you open the project. Background terminals end after 24 hours without Orvlet. Commands the agent runs are not affected.",
  "workspace.cloneRepository": "Clone repository…",
  "workspace.findRepositories": "Find repositories…",
};

export default terminalAndRepositoryMessages;
