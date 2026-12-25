import { PULL_REQUEST_REVIEW_PROMPT } from "@orvlet/shared";

/**
 * Selecting the PR-opened trigger starts code and security reviews by default, while preserving a
 * user's existing automation instructions.
 */
export function promptAfterAutomationTriggerSelection(
  currentPrompt: string,
  previousKind: string,
  nextKind: string,
): string {
  if (previousKind === nextKind || nextKind !== "pull-request-opened" || currentPrompt.trim()) {
    return currentPrompt;
  }
  return PULL_REQUEST_REVIEW_PROMPT;
}
