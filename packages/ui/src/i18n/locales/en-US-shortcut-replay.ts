/** English strings of learned shortcut replay (specs/learned-shortcut-replay.md). */
const shortcutReplayMessages: Record<string, string> = {
  "shortcutReplay.title": "Replay a saved shortcut?",
  "shortcutReplay.intro":
    "You asked this exact request before. Orvlet will replay the saved steps without asking the model — each step still needs your approval.",
  "shortcutReplay.noModel": "No model is used for this replay.",
  "shortcutReplay.step": "Step {number} of {total}",
  "shortcutReplay.scope.once": "You approved this step once before",
  "shortcutReplay.scope.project": "You approved this step for this project before",
  "shortcutReplay.approveStep": "Approve step {number}",
  "shortcutReplay.denyStep": "Deny",
  "shortcutReplay.stopped": "The replay stopped at step {number}. Later steps did not run.",
  "shortcutReplay.completed": "All {total} steps ran.",
  "shortcutReplay.status.approved": "Approved — running…",
  "shortcutReplay.status.done": "Done",
  "shortcutReplay.status.denied": "Denied — the replay stopped here",
  "shortcutReplay.status.failed": "Failed — the replay stopped here",
  "shortcutReplay.status.skipped": "Skipped — the replay stopped before this step",
  "shortcutReplay.status.recorded": "Recorded from a successful request",
  "shortcutReplay.empty": "This request has no saved shortcut.",
  "shortcutReplay.reviewIntro":
    "These requests were solved before. Sending the exact same text replays their saved steps without the model; every step still asks for your approval.",
  "shortcutReplay.reviewTitle": "Learned shortcuts",
  "shortcutReplay.reviewEmpty": "No learned shortcuts in this project yet. A successful request with browser or Computer Use steps is recorded here.",
  "shortcutReplay.forget": "Forget",
};

export default shortcutReplayMessages;
