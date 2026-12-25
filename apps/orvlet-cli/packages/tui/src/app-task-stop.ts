/** Task cancellation belongs to the TUI's existing active-turn controller (specs/cli-task-commands.md). */
export function handleTaskStopCommand(input: {
  text: string;
  sessionId?: string;
  controller?: AbortController;
  hasAttachments: boolean;
}): string | undefined {
  if (!/^\/tasks\s+stop(?:\s|$)/iu.test(input.text)) return undefined;
  const match = /^\/tasks\s+stop(?:\s+(\S+))?\s*$/iu.exec(input.text);
  if (!match) return "Usage: /tasks stop [full-current-id]";
  if (input.hasAttachments) return "Task commands do not take attachments. Your draft is kept.";
  if (match[1] && match[1] !== input.sessionId) return "Only the task running in this terminal can be stopped here. Give its full id or omit the id.";
  if (!input.controller || input.controller.signal.aborted) return "No active turn is running in this terminal.";
  input.controller.abort();
  return "Stopping the current turn…";
}
