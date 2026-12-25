/** English strings for the T3 Code community requests lane (specs/t3-community-requests.md). */
const t3RequestMessages: Record<string, string> = {
  "settings.appearance.chatLayoutTitle": "Chat and sidebar",
  "settings.appearance.chatLayoutDescription":
    "Reading size, composer width and sidebar density for conversations.",
  "settings.appearance.assistantFontSize": "Assistant reply size",
  "settings.appearance.assistantFontSize.description":
    "Text size of assistant replies only. The interface font, code font and transcript width stay as they are.",
  "settings.appearance.assistantFontSize.interface": "Interface",
  "settings.appearance.assistantFontSize.reset": "Reset",
  "settings.appearance.fullWidthComposer": "Full width composer",
  "settings.appearance.fullWidthComposer.description":
    "The composer and its toolbar use the available conversation pane width instead of the centered column.",
  "settings.appearance.compactSidebarRows": "Compact sidebar rows",
  "settings.appearance.compactSidebarRows.description":
    "Shorter single-line task rows in every section. Hover cards and the task header keep the full details.",
  "settings.appearance.showIgnoredFiles": "Show ignored files",
  "settings.appearance.showIgnoredFiles.description":
    "Reveal files matched by .gitignore in the Files panel and @ mentions. Empty by default; Git status is unchanged.",
  "settings.appearance.composerContext": "Composer context meter",
  "settings.appearance.composerContext.description":
    "Show the session context-window usage meter strip above the composer in active threads.",
  "workspaceFileTree.showIgnored": "Show ignored files",
  "workspaceFileTree.showIgnoredDescription":
    "Reveal paths matched by .gitignore in this tree and in file search. Off by default.",
  "taskNesting.parentFolderTitle": "Nested under a task in {path}",
  "taskNesting.nestInFolder": "Nest under a task in another folder…",
  "taskNesting.promote": "Promote to top level",
  "taskNesting.dialogTitle": "Nest under a task in another folder",
  "taskNesting.dialogDescription": "The task keeps its own folder and project. It is shown with a note about its parent, and archiving the parent does not archive it.",
  "taskNesting.folder": "Folder",
  "taskNesting.noTasks": "No other task in that folder.",
  "taskNesting.noFolders": "Open another local project first; there is no other folder to nest under.",
  "taskNesting.failed": "Could not nest the task.",
  "spaces.trigger": "Space: {name}",
  "spaces.all": "All projects",
  "spaces.menuLabel": "Spaces",
  "spaces.new": "New Space…",
  "spaces.newPlaceholder": "Space name",
  "spaces.create": "Create",
  "spaces.rename": "Rename…",
  "spaces.delete": "Delete this Space",
  "spaces.deleteNote": "Deleting a Space keeps every project, task, collection and folder.",
  "spaces.projects": "Projects in this Space",
  "spaces.projectOrder": "Project order",
  "spaces.collections": "Collections in this Space",
  "spaces.moveUp": "Move up",
  "spaces.moveDown": "Move down",
  "spaces.pinHere": "Pin in Space “{name}”",
  "spaces.unpinHere": "Unpin from Space “{name}”",
  "spaces.pinsTitle": "Pinned in {name}",
  "spaces.unpin": "Unpin",
  "spaces.noCollections": "No collections yet",
  "spaces.pinnedTasks": "Pinned tasks in this Space",
  "spaces.noPinnedTasks": "Pin tasks to show them here",
  "spaces.emptyHint": "No projects in this Space yet. Use the Space menu to add projects.",
};

export default t3RequestMessages;
