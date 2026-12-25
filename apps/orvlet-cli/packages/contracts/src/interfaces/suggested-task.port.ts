// SuggestTask / DismissSuggestedTask (specs/suggested-tasks.md). The protocol host implements this
// port per session by asking the owning Host, which stores suggestions with this runtime's own task
// in its own workspace. The model never chooses a workspace or a task.

/** Thrown when the Host does not store suggestions, so the tool can say so instead of failing. */
export class SuggestedTaskUnavailableError extends Error {
  constructor(message = "Suggested tasks are not available on this Orvlet host.") {
    super(message);
    this.name = "SuggestedTaskUnavailableError";
  }
}

export interface SuggestedTaskPort {
  suggest(input: {
    sessionId: string;
    toolCallId: string;
    title: string;
    prompt: string;
    reason: string;
    abortSignal?: AbortSignal;
  }): Promise<{ suggestionId: string }>;
  dismiss(input: {
    sessionId: string;
    suggestionId: string;
    reason?: string;
    abortSignal?: AbortSignal;
  }): Promise<{ status: "dismissed" | "already_closed" | "not_found" }>;
}
