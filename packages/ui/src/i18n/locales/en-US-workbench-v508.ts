/** English strings of the ledger v508 workbench rows (attachment privacy, media viewer, time and focus). */
const workbenchV508Messages: Record<string, string> = {
  // specs/attachment-privacy-blocks.md
  "chat.attachments.privacyBlocked.title": "macOS is blocking access to {locations}",
  "chat.attachments.privacyBlocked.body":
    "The attachment was added, but Orvlet is not allowed to read it. The agent will be told it is blocked. To allow access, turn on Orvlet under Files and Folders.",
  "chat.attachments.privacyBlocked.openSettings": "Open Privacy & Security",
  "chat.attachments.privacyBlocked.dismiss": "Dismiss",
  // specs/media-viewer.md
  "mediaViewer.copy": "Copy image",
  "mediaViewer.copyFrame": "Copy current frame",
  "mediaViewer.copied": "Copied to the clipboard",
  "mediaViewer.copyFailed": "Could not copy this media",
  "mediaViewer.previousFrame": "Previous frame (,)",
  "mediaViewer.nextFrame": "Next frame (.)",
  "mediaViewer.play": "Play",
  "mediaViewer.pause": "Pause",
  "mediaViewer.speed": "Playback speed",
  "mediaViewer.open": "Open full screen",
  // specs/time-and-focus.md
  "settings.timeAndFocus.title": "Time and focus",
  "settings.timeAndFocus.description":
    "Local timers only. Scheduled tasks keep running during quiet hours; their notifications arrive when quiet hours end.",
  "settings.timeAndFocus.breaks": "Break reminders",
  "settings.timeAndFocus.breaksDescription":
    "Remind me to take a break after a stretch of continuous use. A few idle minutes start a new stretch.",
  "settings.timeAndFocus.activeMinutes": "Remind after (minutes)",
  "settings.timeAndFocus.quietHours": "Quiet hours",
  "settings.timeAndFocus.quietHoursDescription":
    "Hold task notifications and sounds. Approvals and questions still show in the notification badge.",
  "settings.timeAndFocus.quietHoursWindow": "Quiet from – until",
  "settings.timeAndFocus.quietStart": "Quiet hours start",
  "settings.timeAndFocus.quietEnd": "Quiet hours end",
  "settings.timeAndFocus.quietDays": "Days quiet hours start",
  // specs/task-history-insights.md, specs/share-my-setup.md
  "settings.insights.title": "Insights",
  "settings.shareSetup.title": "Share my setup",
  "settings.advanced.title": "Advanced",
};

export default workbenchV508Messages;
