/** English strings for the settings trust stream (specs/settings-structure.md). */
const settingsTrustMessages: Record<string, string> = {
  "settingsTrust.save.failed": "Settings were not saved: {message}",
  "settingsTrust.save.failedNoReason": "Settings were not saved. Try again.",
  "settingsTrust.save.unreadableFile":
    "Settings could not be saved because the settings file could not be read. {message}",
  "settingsTrust.knowledge.discardTitle": "Discard unsaved changes?",
  "settingsTrust.knowledge.discardBody":
    "Your edits to AGENTS.md or the instructions for every turn are not saved. Keep editing to save them, or discard them and close.",
  "settingsTrust.knowledge.keepEditing": "Keep editing",
  "settingsTrust.knowledge.discard": "Discard",
  "settingsTrust.localModels.getModel": "Get a model",
  "settingsTrust.localModels.addCloudProvider": "Add a cloud provider",
  "settingsTrust.localModels.emptyDescription":
    "The built-in Orvlet Engine above needs no other server: use Get a model to download one for it. To use another runtime, start it in Terminal or from its app below, then press Refresh.",
  "settingsTrust.unreadable.title": "Orvlet could not read your settings file",
  "settingsTrust.unreadable.body":
    "Default settings are in use for this session. The file was not changed or overwritten. Settings stored in this file cannot be saved until you fix or remove it. Theme, text size and notification preferences still save locally.",
  "settingsTrust.unreadable.file": "Settings file: {path}",
  "settingsTrust.unreadable.copy": "A copy was saved to: {path}",
  "settingsTrust.unreadable.showFile": "Show file",
  "settingsTrust.unreadable.showFileFailed": "The settings file could not be shown: {message}",
  "settingsTrust.unreadable.retry": "Retry",
  "settingsTrust.unreadable.retrying": "Checking…",
  "settingsTrust.unreadable.stillUnreadable": "The file still could not be read.",
  "settingsTrust.essentials.nav": "Essentials",
  "settingsTrust.essentials.intro":
    "The few settings most people change. Every other setting is on the full pages, and nothing here replaces them.",
  "settingsTrust.essentials.basicsTitle": "Basics",
  "settingsTrust.essentials.moreTitle": "More settings",
  "settingsTrust.essentials.open": "Open",
  "settingsTrust.essentials.link.modelProvider": "Models & providers",
  "settingsTrust.essentials.link.modelProvider.description": "Add a model provider and choose your default models.",
  "settingsTrust.essentials.link.privacy": "Privacy & network",
  "settingsTrust.essentials.link.privacy.description": "Approvals, proxy settings and where model requests go.",
  "settingsTrust.essentials.link.shortcuts": "Keyboard shortcuts",
  "settingsTrust.essentials.link.shortcuts.description": "See and change every keyboard shortcut.",
  "settingsTrust.essentials.link.dataStorage": "Data & storage",
  "settingsTrust.essentials.link.dataStorage.description": "Where Orvlet keeps its data, prompt history and cleanup.",
  "settingsTrust.essentials.link.index": "All settings",
  "settingsTrust.essentials.link.index.description": "Every settings page from A to Z, with search.",
};

export default settingsTrustMessages;
