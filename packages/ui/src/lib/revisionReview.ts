// `/review [branch|commit|range]` (specs/multi-agent-commands.md, "/review"): pure helpers that turn
// the Host's resolved revision diff into change-review candidates and the dialog's store key.
import type { RevisionReviewDiff } from "@orvlet/shared";
import type { ChangeReviewFocus, ChangeReviewResult, ChangeReviewReviewer } from "@orvlet/shared/change-review";
import { formatChangeReviewUsage, type ChangeReviewCandidate } from "@/lib/changeReview.js";

/** Store key of a revision review: the workspace key plus the target as typed. */
export function getRevisionReviewKey(params: {
  workspacePath: string;
  workspaceIdentity?: string | null;
  revision: string;
}): string {
  return `${params.workspaceIdentity?.trim() || params.workspacePath}\u0000revision:${params.revision.trim() || "(current branch)"}`;
}

/**
 * The message of `/review` delivered as a turn (inline) or as a separate review task (detached)
 * (specs/multi-agent-commands.md, "Review delivery"). Pure; the revision was resolved by the Host.
 */
export function buildReviewTurnPrompt(diff: Pick<RevisionReviewDiff, "label" | "baseCommit" | "headCommit" | "files">): string {
  const count = diff.files.length;
  return [
    `Review the ${diff.label} (\`git diff ${diff.baseCommit.slice(0, 12)}..${diff.headCommit.slice(0, 12)}\`, ${count} ${count === 1 ? "file" : "files"}).`,
    "Read the diff and the code around it. Report each problem as a finding: priority P0 (must not merge) to P3 (minor), the file and line, what is wrong and why it matters, most important first. End with one line: Blocking issues, Changes requested, Approve with suggestions, or No issues found.",
    "Do not change any files and do not run commands that change the repository.",
  ].join("\n\n");
}

/** Candidates for collectChangeReviewFiles, in the Host's order. */
export function revisionReviewCandidates(diff: Pick<RevisionReviewDiff, "files">): ChangeReviewCandidate[] {
  return diff.files.map((file) => ({
    changePath: file.path,
    displayPath: file.path,
    kind: file.kind === "deleted" ? "deleted" : file.kind,
    diff: file.binary
      ? { availability: "binary", patch: null, beforeContent: null, afterContent: null }
      : file.patch
        ? { availability: "patch", patch: file.patch, beforeContent: null, afterContent: null }
        : { availability: "truncated", patch: null, beforeContent: null, afterContent: null },
  }));
}

/** Revisions never change, so the fingerprint names the commit and the findings are never stale. */
export function revisionReviewFingerprint(diff: Pick<RevisionReviewDiff, "headCommit">, path: string): string {
  return `revision:${diff.headCommit}:${path}`;
}

// ── Parallel reviewers (specs/multi-agent-commands.md, "Parallel reviewers and consensus") ──

type ReviewerResult = NonNullable<ChangeReviewResult["reviewers"]>[number];

const FOCUS_LABELS: Readonly<Record<ChangeReviewFocus, string>> = {
  general: "general",
  correctness: "correctness",
  security: "security",
  tests: "tests and maintainability",
};

/** "correctness, security, tests and maintainability" or "a/x, b/y". */
export function describeReviewers(reviewers: readonly ChangeReviewReviewer[]): string {
  return reviewers
    .map((reviewer) =>
      reviewer.modelSelection
        ? `${reviewer.modelSelection.providerId}/${reviewer.modelSelection.modelId}`
        : FOCUS_LABELS[reviewer.focus],
    )
    .join(", ");
}

/** "Consensus: revise (2 of 3)", or "Consensus: reject (1 of 2 votes; 1 reviewer failed)". */
export function formatChangeReviewConsensus(
  consensus: NonNullable<ChangeReviewResult["consensus"]>,
  reviewers?: ChangeReviewResult["reviewers"] | null,
): string {
  const total = consensus.accept + consensus.revise + consensus.reject;
  const failed = reviewers?.filter((reviewer) => reviewer.status === "failed").length ?? 0;
  if (failed === 0) return `Consensus: ${consensus.vote} (${consensus[consensus.vote]} of ${total})`;
  return `Consensus: ${consensus.vote} (${consensus[consensus.vote]} of ${total} ${total === 1 ? "vote" : "votes"}; ${failed} ${failed === 1 ? "reviewer" : "reviewers"} failed)`;
}

/** "Reviewer 2 · security · p/m · votes revise · 3 findings · 1,200 tokens · <$0.01". */
export function describeReviewerResult(index: number, reviewer: ReviewerResult): string {
  const parts = [`Reviewer ${index + 1}`, FOCUS_LABELS[reviewer.focus], `${reviewer.model.providerId}/${reviewer.model.modelId}`];
  if (reviewer.status === "failed") {
    parts.push(`failed: ${reviewer.error ?? "no answer"}`);
    return parts.join(" · ");
  }
  if (reviewer.vote) parts.push(`votes ${reviewer.vote}`);
  if (reviewer.findingCount !== undefined) {
    parts.push(`${reviewer.findingCount} ${reviewer.findingCount === 1 ? "finding" : "findings"}`);
  }
  const usage = formatChangeReviewUsage(reviewer.usage, reviewer.costUsd);
  if (usage) parts.push(usage);
  return parts.join(" · ");
}
