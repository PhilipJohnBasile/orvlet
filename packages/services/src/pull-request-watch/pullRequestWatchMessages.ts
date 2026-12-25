// Follow-up text for watched pull requests (specs/pull-request-watch.md "Content"). Pure functions.
import type { GitHubCheck, GitHubReviewComment, PullRequestWatchRecord } from "@orvlet/shared";

export const FAILED_LOG_TOTAL_CHARS = 12_000;
export const FAILED_LOG_MAX_RUNS = 3;
export const REVIEW_BATCH_MAX = 20;
const HUNK_TAIL_LINES = 8;

// eslint-disable-next-line no-control-regex -- ANSI escape sequences are control characters by definition.
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/** GitHub Actions run id from a check link such as `/actions/runs/123/job/456`. */
export function actionsRunIdFromLink(link: string | null): string | null {
  if (!link) return null;
  const match = /\/actions\/runs\/(\d{1,20})(?:[/?#]|$)/.exec(link);
  return match?.[1] ?? null;
}

export function failingChecks(checks: readonly GitHubCheck[]): GitHubCheck[] {
  return checks.filter((check) => check.state === "fail");
}

/** Distinct run ids among failing checks, in check order, at most FAILED_LOG_MAX_RUNS. */
export function failingRunIds(checks: readonly GitHubCheck[]): string[] {
  const ids: string[] = [];
  for (const check of failingChecks(checks)) {
    const id = actionsRunIdFromLink(check.link);
    if (id && !ids.includes(id)) ids.push(id);
    if (ids.length >= FAILED_LOG_MAX_RUNS) break;
  }
  return ids;
}

function footer(record: PullRequestWatchRecord): string {
  return `Orvlet sent this because Watch this PR is on for #${record.number}.`;
}

export interface FailedRunLog {
  runId: string;
  text: string | null;
  /** Why no log is included, when text is null. */
  unavailable?: string;
}

/** Keeps the last `limit` characters of all logs together, dividing the budget evenly. */
export function truncateLogs(logs: readonly FailedRunLog[], limit = FAILED_LOG_TOTAL_CHARS): {
  logs: FailedRunLog[];
  truncated: boolean;
} {
  const withText = logs.filter((log) => log.text !== null);
  if (withText.length === 0) return { logs: [...logs], truncated: false };
  const perLog = Math.floor(limit / withText.length);
  let truncated = false;
  const next = logs.map((log) => {
    if (log.text === null) return log;
    const clean = stripAnsi(log.text).trimEnd();
    if (clean.length <= perLog) return { ...log, text: clean };
    truncated = true;
    return { ...log, text: clean.slice(clean.length - perLog) };
  });
  return { logs: next, truncated };
}

export function formatCiFollowUp(
  record: PullRequestWatchRecord,
  checks: readonly GitHubCheck[],
  logs: readonly FailedRunLog[],
): string {
  const failing = failingChecks(checks);
  const lines = [
    `CI checks failed on pull request #${record.number} (${record.headRefName} → ${record.baseRefName}). Find the cause, fix it, run the relevant tests locally, then commit and push the fix.`,
    "",
    "Failing checks:",
    ...failing.map((check) => {
      const name = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
      return `- ${name}${check.link ? ` (${check.link})` : ""}`;
    }),
  ];
  const { logs: bounded, truncated } = truncateLogs(logs);
  if (bounded.length === 0) {
    lines.push("", "No failed-run log is available for these checks (it needs GitHub CLI and GitHub Actions).");
  }
  for (const log of bounded) {
    lines.push("");
    if (log.text === null) {
      lines.push(`Log for run ${log.runId} is not available: ${log.unavailable ?? "unknown reason"}.`);
      continue;
    }
    lines.push(`Failed log output for run ${log.runId}:`, "```", log.text, "```");
  }
  if (truncated) lines.push("", "The logs were shortened to their last lines.");
  lines.push("", footer(record));
  return lines.join("\n");
}

export function formatConflictFollowUp(record: PullRequestWatchRecord): string {
  return [
    `Pull request #${record.number} has merge conflicts with ${record.baseRefName}. Fetch the latest ${record.baseRefName}, merge or rebase it into ${record.headRefName}, resolve the conflicts, run the relevant tests, then commit and push.`,
    "",
    footer(record),
  ].join("\n");
}

function hunkTail(diffHunk: string): string {
  const lines = diffHunk.split("\n");
  return lines.slice(-HUNK_TAIL_LINES).join("\n");
}

export function formatReviewFollowUp(
  record: PullRequestWatchRecord,
  comments: readonly GitHubReviewComment[],
): string {
  const blocks = comments.map((comment) => {
    const where = comment.line ? `${comment.path}:${comment.line}` : comment.path || "(general)";
    const author = comment.author ?? "a reviewer";
    const hunk = comment.diffHunk ? `\n\`\`\`diff\n${hunkTail(comment.diffHunk)}\n\`\`\`` : "";
    return `- ${author} on ${where}:${hunk}\n  ${comment.body.trim().replace(/\n/g, "\n  ")}`;
  });
  return [
    `Reviewers left ${comments.length} ${comments.length === 1 ? "comment" : "comments"} on pull request #${record.number}. Address each one (change the code, or explain why not), run the relevant tests, then commit and push.`,
    "",
    ...blocks,
    "",
    footer(record),
  ].join("\n");
}

/** Unsent comments, oldest first, bounded to one batch. */
export function nextReviewBatch(
  comments: readonly GitHubReviewComment[],
  cursor: number,
): GitHubReviewComment[] {
  return comments
    .filter((comment) => Number.isSafeInteger(comment.id) && comment.id > cursor)
    .sort((left, right) => left.id - right.id)
    .slice(0, REVIEW_BATCH_MAX);
}
