// Pure presentation helpers for attempt sets (specs/attempts.md): labels, cost text, which attempts a
// cleanup removes and what the confirmation says.
import { formatCostUsd } from "@orvlet/shared/model-cost";
import {
  ATTEMPT_ACTIVE_STATUSES,
  ATTEMPT_CHECK_VERDICT_LABELS,
  ATTEMPT_STATUS_LABELS,
  type AttemptCheckRank,
  BOOST_CHECK_STATUS_LABELS,
  BOOST_MAX_CHECKS,
  type BoostCheck,
  type BoostCheckDetection,
  type BoostCheckResult,
  formatModelDisplayName,
  type AttemptSetSnapshot,
  type AttemptSnapshot,
  type AttemptUsage,
} from "@orvlet/shared";

const PROFILE_LABELS: Record<string, string> = { reviewer: "Reviewer", planner: "Planner" };

export function attemptModelLabel(attempt: Pick<AttemptSnapshot, "modelSelection" | "agentProfile">): string {
  const model = attempt.modelSelection ? formatModelDisplayName(attempt.modelSelection.modelId) : "Current model";
  const profile = attempt.agentProfile
    ? (PROFILE_LABELS[attempt.agentProfile] ?? attempt.agentProfile.replace(/^custom:/u, ""))
    : null;
  return profile ? `${model} · ${profile}` : model;
}

export function attemptStatusLabel(attempt: Pick<AttemptSnapshot, "status">): string {
  return ATTEMPT_STATUS_LABELS[attempt.status];
}

export function isAttemptActive(attempt: Pick<AttemptSnapshot, "status">): boolean {
  return ATTEMPT_ACTIVE_STATUSES.includes(attempt.status);
}

/** Cost as the rest of the app shows it: `—` without a price, `≥` when some tokens are unpriced. */
export function attemptCostText(usage: AttemptUsage | undefined): string {
  if (!usage) return "—";
  return formatCostUsd(usage.costUsd, { partial: usage.costUsd !== undefined && usage.unpricedTokens > 0 });
}

export function attemptTokensText(usage: AttemptUsage | undefined): string {
  if (!usage) return "—";
  return `${usage.totalTokens.toLocaleString("en-US")} tokens`;
}

/** Attempts a cleanup removes: every attempt that still has a worktree, except the applied one. */
export function attemptsToClean(set: Pick<AttemptSetSnapshot, "attempts">): AttemptSnapshot[] {
  return set.attempts.filter((attempt) => attempt.status !== "applied" && attempt.status !== "removed" && Boolean(attempt.worktreePath));
}

export function describeAttemptCleanup(attempts: readonly AttemptSnapshot[]): string {
  const lines = attempts.map(
    (attempt) =>
      `Attempt ${attempt.index}${attempt.branch ? ` (${attempt.branch})` : ""}${isAttemptActive(attempt) ? ", still running, is stopped" : ""}`,
  );
  return [
    `This deletes ${attempts.length === 1 ? "the worktree folder" : `${attempts.length} worktree folders`} with any uncommitted changes, deletes each branch that has no commits of its own (a branch with commits is kept and reported), and archives each attempt's task (its history is kept).`,
    ...lines,
  ].join("\n");
}

export function attemptSetSummary(set: Pick<AttemptSetSnapshot, "attempts">): string {
  const counts = new Map<string, number>();
  for (const attempt of set.attempts) counts.set(attemptStatusLabel(attempt), (counts.get(attemptStatusLabel(attempt)) ?? 0) + 1);
  return [...counts.entries()].map(([label, count]) => `${count} ${label.toLowerCase()}`).join(", ");
}

// ---- /boost (specs/multi-agent-commands.md) ----

/** "2 of 3 checks passed", "Running checks…", "Checks waiting", or null when there are none. */
export function boostChecksHeadline(attempt: Pick<AttemptSnapshot, "checkStatus" | "checks">): string | null {
  if (attempt.checkStatus === "pending") return "Checks waiting";
  if (attempt.checkStatus === "running") return "Running checks…";
  const checks = attempt.checks;
  if (!checks || attempt.checkStatus === undefined) return null;
  if (checks.length === 0) return "No checks";
  const passed = checks.filter((check) => check.status === "passed").length;
  const unjudged = checks.filter((check) => check.status === "unjudged").length;
  if (passed === checks.length) return `All ${checks.length} ${checks.length === 1 ? "check" : "checks"} passed`;
  return `${passed} of ${checks.length} checks passed${unjudged > 0 ? `, ${unjudged} not judged (toolchain missing)` : ""}`;
}

/** "pnpm test: failed (exit 1)" */
export function boostCheckLine(check: BoostCheckResult): string {
  const exit = typeof check.exitCode === "number" && check.status !== "passed" ? ` (exit ${check.exitCode})` : "";
  return `${check.command}: ${BOOST_CHECK_STATUS_LABELS[check.status]}${exit}`;
}

/** The compare view's lead line for a boost's review. */
export function boostReviewHeadline(set: Pick<AttemptSetSnapshot, "boost" | "attempts">): string | null {
  const review = set.boost?.review;
  if (!set.boost) return null;
  if (!review) return "The reviewer compares the attempts when every attempt and its checks have finished.";
  if (review.status === "running") return "Comparing the attempts…";
  if (review.status === "stopped") return "Review stopped.";
  if (review.status === "failed") return `Review failed: ${review.error ?? "unknown error"}`;
  const recommended = set.attempts.find((attempt) => attempt.attemptId === review.recommendedAttemptId);
  return recommended ? `Recommended: attempt ${recommended.index}` : "No attempt is recommended.";
}

/** The checks a boost runs: the chosen suggestions in their order, then the other command. */
export function boostChecksFromSelection(
  detection: Pick<BoostCheckDetection, "suggestions"> | null,
  selected: readonly string[],
  other: string,
): BoostCheck[] {
  const checks: BoostCheck[] = (detection?.suggestions ?? [])
    .filter((suggestion) => selected.includes(suggestion.command))
    .map((suggestion) => ({ label: suggestion.label, command: suggestion.command }));
  const extra = other.trim();
  if (extra && !checks.some((check) => check.command === extra)) checks.push({ label: "other", command: extra });
  return checks.slice(0, BOOST_MAX_CHECKS);
}

/** Row 1710: "1st · Checks passed · 12 lines in 2 files" for an attempt's place in the check ranking. */
export function attemptRankLine(rank: AttemptCheckRank): string {
  const change =
    rank.changedLines === undefined
      ? ""
      : ` · ${rank.changedLines.toLocaleString("en-US")} ${rank.changedLines === 1 ? "line" : "lines"} in ${rank.changedFiles ?? 0} ${rank.changedFiles === 1 ? "file" : "files"}`;
  return `#${rank.rank} · ${ATTEMPT_CHECK_VERDICT_LABELS[rank.verdict]}${change}`;
}

/** The attempts in check-ranking order when the compare result has a ranking, else in set order. */
export function attemptsInRankOrder<T extends { attemptId: string; index: number }>(attempts: readonly T[], ranking: readonly AttemptCheckRank[] | undefined): T[] {
  if (!ranking?.length) return [...attempts];
  const position = new Map(ranking.map((rank) => [rank.attemptId, rank.rank]));
  return [...attempts].sort((left, right) => (position.get(left.attemptId) ?? Number.MAX_SAFE_INTEGER) - (position.get(right.attemptId) ?? Number.MAX_SAFE_INTEGER) || left.index - right.index);
}
