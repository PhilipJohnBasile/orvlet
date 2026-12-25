/** English strings for the conversation loop stream. */
const conversationLoopMessages: Record<string, string> = {
  "chat.turnFailed.choicesHint": "Try again reruns the prompt from the start. Continue keeps the work so far and carries on.",
  "chat.turnFailed.continueHint": "Continue keeps the work so far and carries on.",
  "chat.turnFailed.retryTitle": "Rerun this prompt from the start",
  "chat.turnFailed.continue": "Continue",
  "chat.turnFailed.continueTitle": "Keep the work so far and carry on",
  "chat.queue.attachmentsOnly": "(attachments only)",
  "chat.queue.chip.attachments": "{count, plural, one {# attachment} other {# attachments}}",
  "chat.queue.chip.model": "Runs with {model}",
  "chat.queue.chip.plan": "Plan",
  "chat.queue.chip.plan.title": "Runs in Plan mode",
  "appError.restart": "Restart Orvlet",
  "chat.stop.stopping": "Stopping…",
  "chat.stop.failed": "Couldn't stop the current response. Try Stop again.",
  "chat.queue.sendNow.tooltip": "Stops the current turn and sends this message",
  "chat.queue.steer": "Steer",
  "chat.queue.steer.tooltip": "Adds this message to the running turn; running work moves to Background tasks",
  "chat.queue.runNow.tooltip": "Stops the current turn and compacts the conversation",
  "chat.turnFailed.reasonWithMessage": "{hint} {message}",
  "chat.turnFailed.reason.usageLimit": "The provider's usage or rate limit was reached.",
  "chat.turnFailed.reason.authentication": "The provider did not accept the credentials.",
  "chat.turnFailed.reason.contextTooLong": "The conversation is too long for the model's context.",
  "chat.turnFailed.reason.modelUnavailable": "The model is not available.",
  "chat.turnFailed.reason.network": "The network request did not complete.",
};

export default conversationLoopMessages;
