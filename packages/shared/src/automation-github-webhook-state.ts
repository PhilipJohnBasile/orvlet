import { COMMENT_COMMAND_ACTIVITY_LIMIT, type OrvletAutomationEventActivity, type OrvletAutomationEventState } from "./automation-event-state.js";
import { MCP_EVENT_SEEN_LIMIT } from "./automation-mcp-event.js";

/** Consumed in the same database transaction as a signed delivery's single-flight run claim. */
export function consumeGitHubWebhookDelivery(
  state: OrvletAutomationEventState, deliveryId: string, at: number,
): OrvletAutomationEventState | null {
  const [next, ...rest] = state.githubPullRequestPending ?? [];
  if (!next || next.deliveryId !== deliveryId || state.seenEventIds?.includes(deliveryId)) return null;
  const revision = state.githubWebhookRevision ?? 0;
  if (!Number.isSafeInteger(revision + 1)) return null;
  const activity: OrvletAutomationEventActivity = {
    at, deliveryId, author: next.pullRequest.author || "unknown", number: next.pullRequest.number,
    url: next.pullRequest.url, instruction: next.pullRequest.title.slice(0, 200), status: "started",
  };
  return {
    ...state, observedAt: at, githubWebhookRevision: revision + 1, githubPullRequestPending: rest,
    seenEventIds: [deliveryId, ...(state.seenEventIds ?? []).filter((id) => id !== deliveryId)].slice(0, MCP_EVENT_SEEN_LIMIT),
    activity: [activity, ...(state.activity ?? []).filter((item) => item.deliveryId !== deliveryId)].slice(0, COMMENT_COMMAND_ACTIVITY_LIMIT),
  };
}
