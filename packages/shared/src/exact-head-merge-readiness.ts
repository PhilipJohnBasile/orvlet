// Fail-closed exact-head merge readiness (specs/exact-head-merge-readiness.md, row 1697).
// Pure contract shared by Pull Request Watch, Git services, the renderer and the CLI.
import type { GitHubCheck } from "./git.js";

export type ExactHeadMergeRefusalReason =
  | "unknown-head-sha"
  | "unreviewed-head"
  | "head-drifted-from-review"
  | "untested-head"
  | "head-drifted-from-tested"
  | "incomplete-paginated-evidence"
  | "pr-not-open"
  | "merge-conflict"
  | "checks-failing"
  | "checks-pending"
  | "changes-requested"
  | "review-required"
  | "open-blockers";

export interface ExactHeadMergeReadinessInput {
  /** Current branch or PR head commit SHA (40-64 lowercase hex). */
  headSha: string | null | undefined;
  /** Commit SHA that was reviewed/confirmed. When required and different from headSha, refuses. */
  reviewedHeadSha?: string | null | undefined;
  /** Whether an explicit reviewedHeadSha match is required (default true). */
  requireReviewedHead?: boolean;
  /** Commit SHA against which checks/tests ran. Defaults to headSha when checks are supplied for headSha. */
  testedHeadSha?: string | null | undefined;
  /** Whether a testedHeadSha match and at least one passing check are required (default true). */
  requireTestedHead?: boolean;
  /** Pull request state ("open" | "closed" | "merged"). Defaults to "open" for local branch checks. */
  state?: "open" | "closed" | "merged" | null;
  /** Whether the pull request is a draft. */
  isDraft?: boolean | null;
  /** GitHub mergeable state ("MERGEABLE" | "CONFLICTING" | "UNKNOWN"). */
  mergeable?: string | null;
  /** GitHub mergeStateStatus ("CLEAN" | "HAS_HOOKS" | "UNSTABLE" | "BLOCKED" | "BEHIND" | "DIRTY" | "UNKNOWN"). */
  mergeStateStatus?: string | null;
  /** GitHub reviewDecision ("APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null). */
  reviewDecision?: string | null;
  /** Checks reported for testedHeadSha / headSha. */
  checks?: readonly GitHubCheck[] | null;
  /** Number of outstanding requested reviewers who have not yet reviewed. */
  requestedReviewersCount?: number;
  /** Number of unresolved review threads or explicit blockers. */
  openBlockersCount?: number;
  /** Pagination completeness flags; any explicit false fails closed. */
  pagination?: {
    checksComplete?: boolean;
    reviewsComplete?: boolean;
    commentsComplete?: boolean;
  };
}

export interface ExactHeadMergeReadinessReport {
  ready: boolean;
  headSha: string | null;
  reviewedHeadSha: string | null;
  testedHeadSha: string | null;
  reasons: ExactHeadMergeRefusalReason[];
  message: string;
}

const HEX_SHA_RE = /^[0-9a-f]{40,64}$/iu;

export function isValidCommitSha(value: string | null | undefined): value is string {
  return typeof value === "string" && HEX_SHA_RE.test(value.trim());
}

function normalizeSha(value: string | null | undefined): string | null {
  if (!isValidCommitSha(value)) return null;
  return value.trim().toLowerCase();
}

const REASON_MESSAGES: Record<ExactHeadMergeRefusalReason, string> = {
  "unknown-head-sha": "The branch head commit SHA is missing or invalid.",
  "unreviewed-head": "No reviewed commit SHA is recorded for this branch head.",
  "head-drifted-from-review": "The branch head moved or was rebased after the reviewed commit.",
  "untested-head": "No test or check run is recorded for the current branch head.",
  "head-drifted-from-tested": "The tested commit SHA does not match the current branch head.",
  "incomplete-paginated-evidence":
    "Check, review or comment evidence is incomplete (pagination did not finish).",
  "pr-not-open": "The pull request is closed, already merged, or still a draft.",
  "merge-conflict": "The branch has merge conflicts or is not cleanly mergeable.",
  "checks-failing": "One or more checks on the exact head commit failed.",
  "checks-pending": "Checks on the exact head commit are still running or none have passed.",
  "changes-requested": "A reviewer requested changes on this pull request.",
  "review-required": "Required review approval is still pending.",
  "open-blockers": "Open review blockers or unresolved threads remain.",
};

/**
 * Evaluates whether a branch or pull request is ready to merge under the fail-closed exact-head
 * policy (row 1697): the reviewed and tested commit must equal the exact current head SHA, all
 * paginated evidence must be complete, and no conflicts, failing/pending checks or review blockers
 * may remain.
 */
export function evaluateExactHeadMergeReadiness(
  input: ExactHeadMergeReadinessInput,
): ExactHeadMergeReadinessReport {
  const reasons: ExactHeadMergeRefusalReason[] = [];
  const headSha = normalizeSha(input.headSha);
  const reviewedHeadSha = normalizeSha(input.reviewedHeadSha);
  const testedHeadSha = normalizeSha(input.testedHeadSha);
  const requireReviewed = input.requireReviewedHead ?? true;
  const requireTested = input.requireTestedHead ?? true;

  if (!headSha) {
    reasons.push("unknown-head-sha");
  }

  if (
    input.pagination &&
    (input.pagination.checksComplete === false ||
      input.pagination.reviewsComplete === false ||
      input.pagination.commentsComplete === false)
  ) {
    reasons.push("incomplete-paginated-evidence");
  }

  if (requireReviewed) {
    if (!reviewedHeadSha) {
      reasons.push("unreviewed-head");
    } else if (headSha && reviewedHeadSha !== headSha) {
      reasons.push("head-drifted-from-review");
    }
  } else if (input.reviewedHeadSha !== undefined && input.reviewedHeadSha !== null) {
    if (!reviewedHeadSha || (headSha && reviewedHeadSha !== headSha)) {
      reasons.push("head-drifted-from-review");
    }
  }

  const state = input.state ?? "open";
  if (state !== "open" || input.isDraft === true) {
    reasons.push("pr-not-open");
  }

  if (input.mergeable !== undefined && input.mergeable !== null) {
    const cleanState =
      input.mergeStateStatus === undefined ||
      input.mergeStateStatus === null ||
      input.mergeStateStatus === "CLEAN" ||
      input.mergeStateStatus === "HAS_HOOKS" ||
      input.mergeStateStatus === "UNSTABLE";
    if (input.mergeable !== "MERGEABLE" || !cleanState) {
      reasons.push("merge-conflict");
    }
  }

  const checks = input.checks ?? null;
  if (requireTested) {
    if (input.testedHeadSha !== undefined && input.testedHeadSha !== null && !testedHeadSha) {
      reasons.push("untested-head");
    } else if (testedHeadSha && headSha && testedHeadSha !== headSha) {
      reasons.push("head-drifted-from-tested");
    } else if (!checks || checks.length === 0) {
      reasons.push("untested-head");
    } else {
      const hasFail = checks.some((check) => check.state === "fail");
      const hasPending = checks.some((check) => check.state === "pending");
      const hasPass = checks.some((check) => check.state === "pass");
      if (hasFail) reasons.push("checks-failing");
      if (hasPending || !hasPass) reasons.push("checks-pending");
    }
  } else if (checks && checks.length > 0) {
    if (testedHeadSha && headSha && testedHeadSha !== headSha) {
      reasons.push("head-drifted-from-tested");
    }
    if (checks.some((check) => check.state === "fail")) reasons.push("checks-failing");
    if (checks.some((check) => check.state === "pending")) reasons.push("checks-pending");
  }

  if (input.reviewDecision === "CHANGES_REQUESTED") {
    reasons.push("changes-requested");
  } else if (
    input.reviewDecision === "REVIEW_REQUIRED" ||
    (typeof input.requestedReviewersCount === "number" && input.requestedReviewersCount > 0)
  ) {
    reasons.push("review-required");
  }

  if (typeof input.openBlockersCount === "number" && input.openBlockersCount > 0) {
    reasons.push("open-blockers");
  }

  const ready = reasons.length === 0;
  const message = ready
    ? `Merge ready at exact head ${headSha!.slice(0, 12)}.`
    : `Merge refused (${reasons.join(", ")}): ${reasons.map((reason) => REASON_MESSAGES[reason]).join(" ")}`;

  return {
    ready,
    headSha,
    reviewedHeadSha,
    testedHeadSha: testedHeadSha ?? (checks && checks.length > 0 ? headSha : null),
    reasons,
    message,
  };
}
