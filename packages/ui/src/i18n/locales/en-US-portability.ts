/**
 * English strings of task bundles (specs/task-bundles.md), pull request checkout (specs/github.md),
 * color themes (specs/themes.md), output styles and every-turn instructions (specs/personalization.md).
 */
const portabilityMessages: Record<string, string> = {
  "conversationExport.format.otlpJson": "OTLP/JSON trace (.otlp.json)",
  "conversationExport.trace.description":
    "A local trace of observed task turns, timed model requests and tool calls. Message content, tool input and output are not included; unavailable timings are shown as incomplete coverage.",
  "conversationExport.format.bundle": "Task bundle (.orvlet-task.json)",
  "conversationExport.bundle.description":
    "A versioned file another Orvlet can import as a new task: messages, tool calls, changed files and informational settings. Keys, tokens and home-folder paths are always redacted.",
  "conversationExport.bundle.redactions":
    "Values redacted (keys, tokens, home-folder paths): {count}. Entries: {entries}.",
  "conversationExport.bundle.preparing": "Preparing the preview…",
  "conversationExport.bundle.preview": "Start of the file",
  "quickPick.command.importTask": "Import task…",
  "quickPick.command.checkoutPullRequest": "Check out pull request…",
  "quickPick.command.autoModeSetup": "Set up auto mode…",
  "quickPick.command.createGitTagAtHead": "Git: Create Tag at HEAD",
  "quickPick.command.searchLocalFiles": "Search files on this Mac…",
  "quickPick.command.deleteProjectData": "Delete project data…",
  "quickPick.command.runnerTasks": "Runner tasks…",
};

export default portabilityMessages;
