// specs/app-ui-refresh-2026-10.md: presentation mode, prose width, terminal location, app action
// undo/redo, task color tags, bookmarks, feature lessons.
const appUiRefreshMessages: Record<string, string> = {
  "settings.appearance.proseWidth": "Prose width",
  "settings.appearance.proseWidth.description":
    "Limits how wide the agent's paragraphs are drawn in wide windows (about 70 characters). Tables and code blocks keep the full width.",
  "settings.appearance.proseWidth.full": "Full width",
  "settings.appearance.proseWidth.readable": "Readable (70 ch)",
  "settings.appearance.presentationMode": "Presentation mode",
  "settings.appearance.presentationMode.description":
    "Hides email addresses, organization names and your home folder path from the interface for screen sharing or recording.",
  "settings.appearance.presentationMode.off": "Off",
  "settings.appearance.presentationMode.on": "On",
  "settings.appearance.defaultTerminalLocation": "Terminal location",
  "settings.appearance.defaultTerminalLocation.description":
    "Where the terminal shortcut and environment actions open terminals. A request for another folder or a handoff always opens in the right panel.",
  "settings.appearance.defaultTerminalLocation.bottom": "Bottom panel",
  "settings.appearance.defaultTerminalLocation.right": "Right panel",
  "quickPick.command.openFeatureLessons": "Feature lessons…",
  "quickPick.command.togglePresentationMode": "Toggle presentation mode",
  "settings.shortcuts.command.undoAppAction": "Undo Last App Action",
  "settings.shortcuts.command.redoAppAction": "Redo Last App Action",
  "appActions.nothingToUndo": "Nothing to undo",
  "appActions.nothingToRedo": "Nothing to redo",
  "appActions.undone": "Undone: {action}",
  "appActions.redone": "Done again: {action}",
  "appActions.redoFailed": "Could not redo",
  "settings.notifications.sound.default": "Default sound",
  "settings.notifications.sound.classic": "Classic sound",
  "settings.notifications.sound.none": "No sound",
  "settings.notifications.sound.unavailable": "Unavailable sound",
  "settings.notifications.sound.systemGroup": "System sounds",
  "settings.notifications.sound.importedGroup": "Imported sounds",
  "settings.notifications.sound.import": "Import an audio file…",
  "settings.notifications.sound.preview": "Play the sound for {event}",
  "settings.notifications.soundChoiceFor": "Sound choice for {event}",
  "chat.elicitation.optionPreview": "Preview of the highlighted option",
  "planComments.noteLabel": "Note with your decision",
  "planComments.notePlaceholder": "Add a short note with your decision (optional)",
  "taskList.colorTag": "Color tag",
  "taskList.removeColorTag": "Remove color tag",
  "taskList.colorTagLabel": "Color tag: {color}",
  "taskList.colorCommandDescription": "Tag this task with a color (/color red, /color none to clear)",
  "taskList.colorCommandInvalid": "Unknown color. Use one of: {colors}, or none.",
  "taskList.colorCommandSet": "Color tag set",
  "taskList.colorCommandCleared": "Color tag removed",
};

export default appUiRefreshMessages;
