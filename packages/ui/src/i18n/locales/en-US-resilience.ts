/**
 * English strings of interrupted turns, reasoning display and the advisor model
 * (specs/interrupted-turns.md, specs/transcript-views.md, specs/advisor-model.md).
 */
const resilienceMessages: Record<string, string> = {
  "transcriptSave.failed.title": "This task's messages could not be saved.",
  "transcriptSave.failed.body": "Writing to the transcript failed, so recent messages may be missing after you restart Orvlet. Free disk space or check the storage location, then copy anything you need.",
  "transcriptSave.disabled.title": "Saving is turned off for this task.",
  "transcriptSave.disabled.body": "The environment gave Orvlet no place to store the transcript, so these messages will not be available after you restart Orvlet.",
  "transcriptSave.reason": "System message: {reason}",
  "interruptedTurn.title": "Interrupted.",
  "interruptedTurn.reason.ended": "Orvlet or the agent stopped while this turn was running.",
  "interruptedTurn.reason.sleep": "The Mac went to sleep while this turn was running.",
  "interruptedTurn.reason.network": "The connection to the model was lost.",
  "interruptedTurn.resume": "Resume turn",
  "interruptedTurn.discard": "Discard",
  "interruptedTurn.unknownOutcome":
    "These tool calls were running. Their outcome is unknown, and they will not be run again automatically:",
  "interruptedTurn.moreTools": "and {count} more",
  "interruptedTurn.failed": "The interrupted turn could not be changed.",
  "interruptedTurn.files.changed": "{count} file(s) changed since this turn started.",
  "interruptedTurn.files.late": "The snapshot was taken after the turn's first tool call started.",
  "interruptedTurn.files.restored": "The files were restored to how they were when this turn started.",
  "interruptedTurn.files.show": "Show files",
  "interruptedTurn.files.restore": "Restore files",
  "interruptedTurn.files.undo": "Undo restore",
  "interruptedTurn.files.confirm":
    "Restore {count} file(s) to how they were when this turn started? Files the turn created are deleted. You can undo this.",
  "interruptedTurn.files.confirmRestore": "Restore",
  "interruptedTurn.files.cancel": "Cancel",
  "interruptedTurn.files.more": "and {count} more",
  "interruptedTurn.output.show": "Show last output",
  "interruptedTurn.background.title": "Background commands this turn started that reported no result:",
  "interruptedTurn.terminals.title": "Recent output of this project's terminals when the interruption was found (text only; nothing is run again):",
  "interruptedTurn.terminals.truncated": "(earlier output not shown)",
  "importSync.cursor.title": "Cursor sync stopped:",
  "importSync.cursor.kept": "The saved task was kept. Import the Cursor conversation again to pick up its new messages.",
  "interruptedTurn.background.running": "still running",
  "interruptedTurn.background.unknown": "outcome unknown: the agent that ran it has ended",

  "reasoningDisplay.menuLabel": "Reasoning",
  "reasoningDisplay.option.expanded": "Expanded",
  "reasoningDisplay.option.collapsed": "Collapsed",
  "reasoningDisplay.option.hidden": "Hidden",
  "reasoningDisplay.description.expanded": "Every reasoning block, open.",
  "reasoningDisplay.description.collapsed": "Closed blocks you can open.",
  "reasoningDisplay.description.hidden": "No reasoning blocks. They are still stored.",
  "reasoningDisplay.useDefault": "Use default ({display})",
  "reasoningDisplay.announce": "Reasoning: {display}",
  "reasoningDisplay.settings.label": "Reasoning",
  "reasoningDisplay.settings.description":
    "How the model's reasoning is shown in conversations. Change a task's display from the task's … menu (Reasoning).",
  "reasoningDisplay.settings.saveFailed": "The reasoning setting could not be saved",
  "reasoningDisplay.summaryLabel": "Reasoning summary",
  "reasoningDisplay.summaryLabelWithDuration": "Reasoning summary · {seconds}s",
  "reasoningDisplay.summaryNote":
    "This provider returns a summary of the model's reasoning, not the full reasoning.",

  "advisor.picker.titleOff": "Advisor: Off",
  "advisor.picker.titleOn": "Advisor: {model}",
  "advisor.picker.description":
    "A second model the agent can consult with AskAdvisor. Off by default; each consultation costs tokens on that model.",
  "advisor.picker.off": "Off",
  "advisor.picker.failed": "The advisor could not be changed",
  "delegation.picker.title": "Subagents: {mode}",
  "delegation.picker.description": "Whether the agent may start subagents in this task. Applies from the next model request.",
  "delegation.picker.off": "Off",
  "delegation.picker.on_request": "When asked",
  "delegation.picker.proactive": "Proactive",
  "delegation.picker.failed": "The subagent setting could not be changed",
  "advisor.tool.kind": "Asked the advisor",
  "advisor.tool.running": "Asking the advisor",
  "advisor.tool.title": "Advisor",
  "advisor.tool.noAdvice": "No advice yet.",
  "advisor.tool.usage": "{model} · {input} in, {output} out · {cost}",
};

export default resilienceMessages;
