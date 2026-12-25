/** English strings for the first-run stream (specs/onboarding.md). */
const firstRunMessages: Record<string, string> = {
  // The Your Mac card.
  "firstRun.card.checking": "Checking this Mac…",
  "firstRun.card.readyNow": "Ready now on this Mac",
  "firstRun.card.useThis": "Use this",
  "firstRun.card.settingUp": "Setting up…",
  "firstRun.card.orDownload": "Or download a model made for this Mac:",
  "firstRun.card.modelSize": "Model size",
  "firstRun.card.alternativeFacts": " · {size} GB · {note}",
  "firstRun.card.recommended": "Recommended",
  "firstRun.card.resume": "Resume",
  "firstRun.card.continueInBackground": "Continue in background",
  // The source line under the offered model.
  "firstRun.source.line": "Source: {baseModel} by {publisher}, converted by {conversion} · {licence} · {size} GB download",
  "firstRun.source.engineLicence": "Licence: {name} (from the Orvlet Engine)",
  "firstRun.source.cardLicence": "Licence: {license} (from the model card, read {date})",
  // Download progress and failures.
  "firstRun.download.starting": "Starting the download…",
  "firstRun.download.waiting": "Waiting to start the download…",
  "firstRun.download.verifying": "Checking the download…",
  "firstRun.download.percent": "Downloading… {percent}%",
  "firstRun.download.pausedAt": "Paused at {percent}%",
  "firstRun.download.ofTotal": "{received} of {total}",
  "firstRun.download.rate": "{rate}/s",
  "firstRun.download.sizeGb": "{value} GB",
  "firstRun.download.sizeMb": "{value} MB",
  "firstRun.download.sizeKb": "{value} KB",
  "firstRun.download.lessThanMinute": "less than a minute left",
  "firstRun.download.minutesLeft": "about {minutes} min left",
  "firstRun.download.hoursMinutesLeft": "about {hours} h {minutes} min left",
  "firstRun.download.hoursLeft": "about {hours} h left",
  "firstRun.download.removed":
    "The download is no longer listed by the Orvlet Engine. It may have been removed in Models → Model library → Downloads. You can try again.",
  "firstRun.download.offline":
    "Work offline is on, so Orvlet cannot download a model. Turn off Work offline in Settings → Privacy & network (or the app menu's Work Offline item), then try again.",
  "firstRun.download.failureNoDetail": "{lead} You can try again or use a cloud model.",
  "firstRun.download.failureWithDetail": "{lead} The Orvlet Engine said: {detail}",
  "firstRun.download.failed": "The download failed.",
  "firstRun.download.pausedLead": "The download paused.",
  "firstRun.download.stopped": "The download stopped.",
  "firstRun.download.couldNotStart": "The download could not start.",
  "firstRun.download.couldNotResume": "The download could not resume.",
  // Closing the dialog while the first model downloads.
  "firstRun.close.title": "Your model is still downloading",
  "firstRun.close.body":
    "The download can keep going after this window closes; you can follow it in Models → Model library → Downloads.",
  "firstRun.close.queued": " Your message goes back to the composer so it is not lost.",
  "firstRun.close.keep": "Keep downloading",
  "firstRun.close.cancel": "Cancel download",
  "firstRun.close.stay": "Stay here",
  // The engine page of the runtime view.
  "firstRun.runtime.advancedTrio": "Advanced: Fast, Deep and Comparison models",
  "firstRun.runtime.trioFacts": "{size} · Listed licence: {license}",
};

export default firstRunMessages;
