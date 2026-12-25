// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import {
  evaluateExactHeadMergeReadiness,
  type GitHubMergePullRequestRequest,
  type GitHubResult,
} from "@orvlet/shared";
import type { GitHubService } from "./githubService.js";

/**
 * Merge from the location strip (row 2067, specs/github.md "Merge from the location strip").
 * The renderer asks only after the user confirmed the number, title, branches, method and head
 * commit. The Host then re-reads the live pull request and its checks and refuses unless the
 * live head equals the confirmed head and the exact-head readiness policy passes (row 1697).
 * Nothing here merges silently, retries, or runs without a confirmed head.
 */
export async function mergeConfirmedPullRequest(
  github: Pick<GitHubService, "getPullRequestDetails" | "getChecks" | "mergePullRequest">,
  request: GitHubMergePullRequestRequest,
): Promise<GitHubResult<{ number: number; removedCredits?: string[] }>> {
  const base = {
    workspacePath: request.workspacePath,
    ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
    number: request.number,
  };
  const details = await github.getPullRequestDetails(base);
  if (!details.ok) return details;
  const checks = await github.getChecks(base);
  if (!checks.ok) return checks;
  const live = details.value;
  const checksOnHead = checks.value;
  const readiness = evaluateExactHeadMergeReadiness({
    headSha: live.headSha,
    reviewedHeadSha: request.headSha,
    requireReviewedHead: true,
    testedHeadSha:
      checksOnHead.length > 0 && checksOnHead.every((check) => check.state === "pass" || check.state === "skipping")
        ? live.headSha
        : null,
    requireTestedHead: checksOnHead.length > 0,
    state: live.state,
    isDraft: live.isDraft,
    mergeable: live.mergeable,
    mergeStateStatus: live.mergeStateStatus,
    reviewDecision: live.reviewDecision,
    checks: checksOnHead,
  });
  if (!readiness.ready) return { ok: false, error: { code: "failed", message: readiness.message } };
  return github.mergePullRequest(request);
}
