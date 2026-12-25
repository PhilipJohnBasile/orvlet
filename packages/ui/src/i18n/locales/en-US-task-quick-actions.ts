/** English strings of the task quick actions (specs/task-quick-actions.md). */
const taskQuickActionMessages: Record<string, string> = {
  // §1 Turn into skill
  "taskQuickActions.turnIntoSkill": "Turn into skill…",
  "taskQuickActions.waitForTask": "Wait until the task finishes.",
  "taskQuickActions.skillStarted": "Looking for a reusable skill in this task…",
  "taskQuickActions.skillReady": "Skill suggestion ready. Open the task to review and save it.",
  "taskQuickActions.skillNone": "No reusable skill found in this task.",
  "taskQuickActions.skillNoModel":
    "No model is available to review the task. Choose a Title generation model in Models.",
  "taskQuickActions.skillCancelled": "The skill review was cancelled.",
  "taskQuickActions.skillFailed": "The skill review failed.",
  "taskQuickActions.skillPending":
    "A skill suggestion for this task is already waiting. Open the task to review it.",
  "taskQuickActions.skillRunning": "This task is already being reviewed.",
  "taskQuickActions.skillLocalOnly": "Turning a task into a skill is available for local projects.",
  // §2 Auto-archive
  "taskQuickActions.autoArchived": "PR #{number} {state}. Archived “{title}”.",
  "taskQuickActions.autoArchiveSkippedRunning":
    "PR #{number} {state}. The task was not archived because it is running.",
  "taskQuickActions.autoArchiveSkippedDirty":
    "PR #{number} {state}. The task was not archived because it has uncommitted changes.",
  "taskQuickActions.autoArchiveSkippedScheduled":
    "PR #{number} {state}. The task was not archived because an automation created it.",
  "taskQuickActions.autoArchiveFailed": "PR #{number} {state}. The task could not be archived.",
  "taskQuickActions.prMerged": "merged",
  "taskQuickActions.prClosed": "was closed",
  // §3 Mark as completed
  "taskQuickActions.markCompleted": "Mark as completed",
  "taskQuickActions.markNotCompleted": "Mark as not completed",
  "taskQuickActions.completedLabel": "Completed",
  "taskQuickActions.completedFailed": "Could not update the task.",
  // §4 Unread and recent tasks
  "taskQuickActions.markedAllRead": "Marked {count} tasks as read.",
  "taskQuickActions.markedOneRead": "Marked 1 task as read.",
  "taskQuickActions.noUnread": "No unread tasks",
  "taskQuickActions.markAllReadFailed": "Some tasks could not be marked as read.",
  "taskQuickActions.recentTasks": "Recent tasks",
  "taskQuickActions.recentTasksHint": "Release to open. Tab moves, Esc cancels.",
  "taskQuickActions.noRecentTasks": "No other recent task",
  // §7 Read aloud
  "taskQuickActions.readAloud": "Read aloud",
  "taskQuickActions.pauseReading": "Pause reading",
  "taskQuickActions.resumeReading": "Resume reading",
  "taskQuickActions.stopReading": "Stop reading",
  "taskQuickActions.noLocalVoice": "No local system voice is available",
  // §8 Fork and pull request
  "taskQuickActions.openTaskFirst": "Open a task first.",
  "taskQuickActions.nothingToFork": "This task has no finished turn to fork yet.",
  "taskQuickActions.noPullRequest": "No pull request for this task.",
  "taskQuickActions.pullRequestLookupFailed": "Could not look up the pull request: {message}",
  // §9 Send in background
  "taskQuickActions.backgroundStarted": "Task started",
  "taskQuickActions.open": "Open",
  // §10 Annotate page
  "taskQuickActions.annotatePage": "Annotate page",
  "taskQuickActions.annotateNoComposer": "Open a task to attach the annotation.",
  "taskQuickActions.annotateFailed": "Could not capture the page.",
  // §6 Transcript width
  "settings.appearance.transcriptWidth": "Transcript width",
  "settings.appearance.transcriptWidth.description":
    "How wide the conversation and the composer may grow. Medium is the default.",
  "settings.appearance.transcriptWidth.narrow": "Narrow",
  "settings.appearance.transcriptWidth.medium": "Medium",
  "settings.appearance.transcriptWidth.wide": "Wide",
  // Settings → Shortcuts and the Keyboard Shortcuts sheet
  "settings.shortcuts.command.clearAllUnread": "Mark All Tasks as Read",
  "settings.shortcuts.command.nextRecentTask": "Next Recent Task",
  "settings.shortcuts.command.previousRecentTask": "Previous Recent Task",
  "settings.shortcuts.command.jumpToPreviousPrompt": "Jump to Previous Prompt",
  "settings.shortcuts.command.jumpToNextPrompt": "Jump to Next Prompt",
  "settings.shortcuts.command.forkSession": "Fork Session",
  "settings.shortcuts.command.openSessionPullRequest": "Open Session Pull Request",
  "settings.shortcuts.command.task.regenerateTitle": "Regenerate Task Title",
  "taskQuickActions.titleRegenerateRequested": "Regenerating task title…",
  "settings.shortcuts.command.composerSendInBackground": "Send in Background (New Task)",
  "settings.shortcuts.command.composerSteer": "Steer the Running Reply",
  "settings.shortcuts.command.composerQueueFollowup": "Queue as Follow-up While Running",
  "settings.shortcuts.command.composerInterruptSend": "Interrupt and Send While Running",
};

export default taskQuickActionMessages;
