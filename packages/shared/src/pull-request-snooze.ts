// Snooze a task until its pull request changes (specs/pull-request-watch.md, "Snooze", row 3075).
// Pure: the baseline taken when the task is snoozed, and the check that decides it should wake.
// Nothing here performs I/O or starts an agent turn.

/** The part of a watch's facts the snooze reads (structural, so this module imports nothing). */
export interface PullRequestSnoozeFacts {
  state: "open" | "closed" | "merged";
  reviewDecision: string | null;
  mergeable: string | null;
  checks: ReadonlyArray<{ name: string; workflow: string | null; state: string }>;
  reviewCommentIds: readonly number[];
  /** Plain conversation (issue) comment ids; present only while a snooze is active (row 3075). */
  conversationCommentIds?: readonly number[];
}

export type PullRequestSnoozeReason = "review" | "comment" | "check" | "conflict" | "merged" | "closed";

/** What the pull request looked like when the task was snoozed. */
export interface PullRequestSnoozeBaseline {
  state: PullRequestSnoozeFacts["state"];
  reviewDecision: string | null;
  conflicting: boolean;
  /** Review comment ids that already existed. */
  commentIds: number[];
  /** Plain conversation comment ids that already existed; absent when they could not be read. */
  conversationCommentIds?: number[];
  /** Check name → state, for completed checks (pass, fail, skipping, cancel). */
  completedChecks: Record<string, string>;
}

export interface PullRequestSnooze {
  state: "snoozed" | "woke";
  at: number;
  baseline: PullRequestSnoozeBaseline;
  /** Present once the task woke. */
  wokeAt?: number;
  reasons?: PullRequestSnoozeReason[];
  /** The one note naming what changed, shown once when the task returns to the sidebar. */
  note?: string;
  /** The renderer showed the note; the snooze record is then removed. */
  noteShown?: boolean;
}

const MAX_BASELINE_COMMENTS = 500;
const MAX_BASELINE_CHECKS = 200;

function checkKey(check: PullRequestSnoozeFacts["checks"][number]): string {
  return check.workflow ? `${check.workflow} / ${check.name}` : check.name;
}

/** The baseline for a snooze, from the facts of the last poll. Returns null while the facts are unknown. */
export function capturePullRequestSnoozeBaseline(facts: PullRequestSnoozeFacts | null): PullRequestSnoozeBaseline | null {
  if (!facts) return null;
  const completedChecks: Record<string, string> = {};
  for (const check of facts.checks.slice(0, MAX_BASELINE_CHECKS)) {
    if (check.state !== "pending") completedChecks[checkKey(check)] = check.state;
  }
  return {
    state: facts.state,
    reviewDecision: facts.reviewDecision,
    conflicting: facts.mergeable === "CONFLICTING",
    commentIds: facts.reviewCommentIds.slice(-MAX_BASELINE_COMMENTS),
    ...(facts.conversationCommentIds ? { conversationCommentIds: facts.conversationCommentIds.slice(-MAX_BASELINE_COMMENTS) } : {}),
    completedChecks,
  };
}

export interface PullRequestSnoozeWake {
  reasons: PullRequestSnoozeReason[];
  /** One sentence naming what changed; empty when nothing changed. */
  note: string;
}

/**
 * Whether the pull request changed since the baseline: a review decision, a new review comment, a
 * check that finished (or finished differently), a merge conflict, or the pull request merged or closed.
 */
export function detectPullRequestSnoozeWake(
  baseline: PullRequestSnoozeBaseline,
  facts: PullRequestSnoozeFacts,
): PullRequestSnoozeWake {
  const reasons: PullRequestSnoozeReason[] = [];
  const parts: string[] = [];
  if (facts.state === "merged" && baseline.state !== "merged") {
    reasons.push("merged");
    parts.push("the pull request was merged");
  } else if (facts.state === "closed" && baseline.state !== "closed") {
    reasons.push("closed");
    parts.push("the pull request was closed");
  }
  if (facts.reviewDecision !== baseline.reviewDecision && facts.reviewDecision !== null) {
    reasons.push("review");
    parts.push(
      facts.reviewDecision === "APPROVED"
        ? "it was approved"
        : facts.reviewDecision === "CHANGES_REQUESTED"
          ? "changes were requested"
          : "it received a review",
    );
  }
  const known = new Set(baseline.commentIds);
  const added = facts.reviewCommentIds.filter((id) => !known.has(id)).length;
  if (added > 0) {
    reasons.push("comment");
    parts.push(`${added} new review comment${added === 1 ? "" : "s"}`);
  }
  if (baseline.conversationCommentIds && facts.conversationCommentIds) {
    const seen = new Set(baseline.conversationCommentIds);
    const fresh = facts.conversationCommentIds.filter((id) => !seen.has(id)).length;
    if (fresh > 0) {
      if (!reasons.includes("comment")) reasons.push("comment");
      parts.push(`${fresh} new comment${fresh === 1 ? "" : "s"}`);
    }
  }
  const changedChecks: string[] = [];
  for (const check of facts.checks) {
    if (check.state === "pending") continue;
    const key = checkKey(check);
    if (baseline.completedChecks[key] !== check.state) {
      changedChecks.push(`${key} ${check.state === "pass" ? "passed" : check.state === "fail" ? "failed" : check.state}`);
    }
  }
  if (changedChecks.length > 0) {
    reasons.push("check");
    parts.push(changedChecks.length <= 2 ? `check ${changedChecks.join(" and ")}` : `${changedChecks.length} checks finished`);
  }
  if (facts.mergeable === "CONFLICTING" && !baseline.conflicting) {
    reasons.push("conflict");
    parts.push("a merge conflict appeared");
  }
  if (reasons.length === 0) return { reasons, note: "" };
  const sentence = parts.join("; ");
  return { reasons, note: `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.` };
}
