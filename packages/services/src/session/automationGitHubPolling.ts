// Poll the signature-based GitHub event triggers. Kept separate from watcher and message-source
// monitoring so each event family owns only its delivery rules.
import type {
  GitHubCheck,
  GitHubPullRequest,
  GitHubRequest,
  GitHubPullRequestNumberRequest,
  GitHubResult,
  GitHubReview,
  OrvletAutomation,
  OrvletAutomationEventState,
} from "@orvlet/shared";
import {
  githubChecksSignature,
  parseReviewSignature,
  reviewSignature,
} from "#src/session/automationGitHubSignatures.js";

export interface AutomationGitHubPollEntry {
  automation: OrvletAutomation;
  eventState: OrvletAutomationEventState;
}

export interface AutomationGitHubPollingPort {
  getPullRequest(request: GitHubRequest): Promise<GitHubResult<GitHubPullRequest | null>>;
  getChecks(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubCheck[]>>;
  getReviews(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubReview[]>>;
}

export interface AutomationGitHubPollOptions {
  github: AutomationGitHubPollingPort;
  setEventState(automationId: string, state: OrvletAutomationEventState): Promise<void>;
  reportError(automationId: string, error: string | null): Promise<void>;
  onFire(fire: {
    automation: OrvletAutomation;
    trigger: "github-checks-failed" | "review-submitted";
    context: string;
    summary: string;
  }): Promise<boolean | void>;
  now(): number;
}

export async function pollAutomationGitHubTrigger(
  item: AutomationGitHubPollEntry,
  kind: "github-checks-failed" | "review-submitted",
  options: AutomationGitHubPollOptions,
): Promise<void> {
  const automation = item.automation;
  const workspace = {
    workspacePath: automation.workspacePath,
    ...(automation.workspaceIdentity ? { workspaceIdentity: automation.workspaceIdentity } : {}),
  };
  const pullRequest = await options.github.getPullRequest(workspace);
  if (!pullRequest.ok) {
    const message =
      pullRequest.error.code === "gh-not-installed" || pullRequest.error.code === "not-configured" || pullRequest.error.code === "auth"
        ? "GitHub triggers need GitHub CLI (gh) signed in for this host."
        : pullRequest.error.message;
    await options.reportError(automation.automationId, message);
    return;
  }
  const previous = item.eventState.lastSignature;
  if (kind === "github-checks-failed") {
    let checks: GitHubCheck[] = [];
    if (pullRequest.value && pullRequest.value.state === "open") {
      const result = await options.github.getChecks({ ...workspace, number: pullRequest.value.number });
      if (!result.ok) {
        await options.reportError(automation.automationId, result.error.message);
        return;
      }
      checks = result.value;
    }
    await options.reportError(automation.automationId, null);
    const { signature, failing } = githubChecksSignature(pullRequest.value, checks);
    if (signature === previous) return;
    await options.setEventState(automation.automationId, { lastSignature: signature, observedAt: options.now() });
    if (previous === undefined || failing.length === 0 || !pullRequest.value) return;
    await options.onFire({
      automation,
      trigger: kind,
      context: `Triggered by: CI checks failed on pull request #${pullRequest.value.number} (${failing.join(", ")}).`,
      summary: `CI checks failed on #${pullRequest.value.number}`,
    });
    return;
  }

  let reviews: GitHubReview[] = [];
  if (pullRequest.value && pullRequest.value.state === "open") {
    const result = await options.github.getReviews({ ...workspace, number: pullRequest.value.number });
    if (!result.ok) {
      await options.reportError(automation.automationId, result.error.message);
      return;
    }
    reviews = result.value;
  }
  await options.reportError(automation.automationId, null);
  const next = reviewSignature(pullRequest.value, reviews);
  if (next.signature === previous) return;
  await options.setEventState(automation.automationId, { lastSignature: next.signature, observedAt: options.now() });
  const last = parseReviewSignature(previous);
  if (previous === undefined || !last || last.prNumber !== next.prNumber || next.maxId <= last.maxId) return;
  const newest = reviews.find((review) => review.id === next.maxId);
  const state = newest?.state ? newest.state.toLowerCase().replace(/_/g, " ") : "submitted";
  await options.onFire({
    automation,
    trigger: kind,
    context: `Triggered by: a review (${state}${newest?.author ? ` by ${newest.author}` : ""}) was submitted on pull request #${next.prNumber}.`,
    summary: `Review (${state}) on #${next.prNumber}`,
  });
}
