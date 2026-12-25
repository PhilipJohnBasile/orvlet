// Settings → Files folder (specs/files-folder.md, row 2517).
const messages = {
  "settings.filesFolder.title": "Files folder",
  "settings.filesFolder.description":
    "The visible folder where files the agent generates are saved. Choose any folder; the default is Documents/Orvlet Files. The app lists what is in it here and in the side panel's Files folder section.",
  "settings.filesFolder.location": "Location",
  "settings.filesFolder.choose": "Choose folder…",
  "settings.filesFolder.reset": "Use default",
  "settings.filesFolder.reveal": "Open in Finder",
  "settings.filesFolder.refresh": "Refresh",
  "settings.filesFolder.loading": "Loading…",
  "settings.filesFolder.unavailable": "This window cannot list local files; the Files folder is available in the desktop app.",
  "settings.filesFolder.empty": "This folder is empty. Files the agent saves here appear in this list.",
  "settings.filesFolder.open": "Open",
  "settings.filesFolder.revealOne": "Reveal",
  "settings.filesFolder.hint":
    "{count} files listed, newest first. Hidden entries are skipped and subfolders are read up to six levels deep.",
} as const;

export default messages;
