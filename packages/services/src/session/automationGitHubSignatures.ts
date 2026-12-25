// Signatures of the GitHub triggers (specs/automation-triggers.md): what was last observed, so a
// state is never reported twice.
import type { GitHubCheck, GitHubPullRequest, GitHubReview } from "@orvlet/shared";

/** Failing-check signature of the current branch's PR, or a passing/empty marker. */
export function githubChecksSignature(pr: GitHubPullRequest | null, checks: readonly GitHubCheck[]): {
  signature: string;
  failing: string[];
} {
  if (!pr || pr.state !== "open") return { signature: "no-open-pr", failing: [] };
  const failing = checks
    .filter((check) => check.state === "fail")
    .map((check) => (check.workflow ? `${check.workflow}/${check.name}` : check.name))
    .sort();
  // The head commit is not in the current-branch PR summary; the check start times identify the run.
  const runs = checks
    .filter((check) => check.state === "fail")
    .map((check) => check.startedAt ?? "")
    .sort()
    .join(",");
  return {
    signature: failing.length ? `fail:${pr.number}:${failing.join(",")}:${runs}` : `ok:${pr.number}`,
    failing,
  };
}

export function reviewSignature(pr: GitHubPullRequest | null, reviews: readonly GitHubReview[]): {
  signature: string;
  prNumber: number | null;
  maxId: number;
} {
  if (!pr || pr.state !== "open") return { signature: "no-open-pr", prNumber: null, maxId: 0 };
  const maxId = reviews.reduce((max, review) => Math.max(max, review.id), 0);
  return { signature: `review:${pr.number}:${maxId}`, prNumber: pr.number, maxId };
}

export function parseReviewSignature(signature: string | undefined): { prNumber: number; maxId: number } | null {
  const match = /^review:(\d+):(\d+)$/.exec(signature ?? "");
  return match ? { prNumber: Number(match[1]), maxId: Number(match[2]) } : null;
}
