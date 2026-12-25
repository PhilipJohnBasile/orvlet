/** English strings of the native desktop edges (specs/native-desktop-edges.md). */
const nativeEdgesMessages: Record<string, string> = {
  "settings.shortcuts.command.findNext": "Find Next",
  "settings.shortcuts.command.findPrevious": "Find Previous",
  "settings.shortcuts.command.showKeyboardShortcuts": "Keyboard Shortcuts",
  "nativeEdges.taskMenu.untitledTask": "Untitled task",
  "nativeEdges.shortcuts.title": "Keyboard Shortcuts",
  "nativeEdges.shortcuts.description":
    "Every command with its current keys. Change them in Settings → Shortcuts.",
  "nativeEdges.shortcuts.search": "Search commands or keys",
  "nativeEdges.shortcuts.noMatches": "No shortcuts match your search.",
  "nativeEdges.shortcuts.command": "Command",
  "nativeEdges.shortcuts.keys": "Keys",
  "nativeEdges.shortcuts.notSet": "Not set",
  "nativeEdges.shortcuts.customize": "Customize Shortcuts…",
  "nativeEdges.settings.showInMenuBar": "Show in menu bar",
  "nativeEdges.settings.showInMenuBarDescription":
    "Adds an Orvlet menu to the menu bar with tasks that are waiting, running or unread.",
  "nativeEdges.settings.showInTray": "Show in system tray",
  "nativeEdges.settings.showInTrayDescription":
    "Adds an Orvlet icon to the system tray with tasks that are waiting, running or unread. Needs a desktop with tray support.",
  "nativeEdges.settings.saveFailed": "The setting couldn't be saved.",
  "nativeEdges.settings.openAtLogin": "Open at login",
  "nativeEdges.settings.openAtLoginDescription": "Start Orvlet when you log in to this computer.",
  "nativeEdges.settings.openAtLoginUnavailable":
    "Available in the installed app. Development builds never register a login item.",
  "nativeEdges.settings.openAtLoginRequiresApproval":
    "Allow Orvlet in System Settings → General → Login Items to finish turning this on.",
  "nativeEdges.settings.openAtLoginFailed": "Open at login couldn't be changed.",
  "nativeEdges.diff.onlyWhitespace": "Only whitespace changed.",
  "nativeEdges.diff.layout": "Diff layout",
  "nativeEdges.diff.style.unified": "Unified",
  "nativeEdges.diff.style.split": "Side by Side",
  "nativeEdges.diff.hideWhitespace": "Hide whitespace changes",
  "nativeEdges.diff.copy": "Copy",
  "nativeEdges.diff.copyPath": "Copy Path",
  "nativeEdges.diff.copyFailed": "Couldn't copy to the clipboard.",
  "nativeEdges.diff.openInEditor": "Open in Editor",
  "nativeEdges.diff.openWith": "Open with",
  "nativeEdges.diff.openWithNewTab": "New tab",
  "nativeEdges.diff.openWithEditor": "Editor",
  "nativeEdges.diff.noEditor": "No editor is installed to open this file.",
  "nativeEdges.diff.openInEditorFailed": "The file couldn't be opened in the editor.",
  "nativeEdges.diff.comment": "Comment…",
  "nativeEdges.diff.commentTitle": "Comment on these lines",
  "nativeEdges.diff.commentLabel": "Comment",
  "nativeEdges.diff.commentPlaceholder": "Tell the task what to change here…",
  "nativeEdges.diff.commentSend": "Send to Task",
  "nativeEdges.diff.commentSent": "Comment sent to the task.",
  "nativeEdges.diff.commentFailed": "The comment couldn't be sent. Your text is kept.",
};

export default nativeEdgesMessages;
