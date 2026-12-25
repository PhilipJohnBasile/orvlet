// The session header's pull request menu (specs/pull-request-header-menu.md, row 2559): title, merge status and checks with
// failing checks first. Pure; the menu component reads the same GitHub state as the Git pane.
export interface PullRequestMenuPullRequest {
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  isDraft: boolean;
  url: string;
  mergeable: string | null;
  reviewDecision: string | null;
}

export interface PullRequestMenuCheck {
  name: string;
  state: "pass" | "fail" | "pending" | "skipping" | "cancel";
  link: string | null;
}

const CHECK_ORDER: Record<PullRequestMenuCheck["state"], number> = { fail: 0, pending: 1, cancel: 2, skipping: 3, pass: 4 };

/** Failing checks first, then pending, cancelled, skipped and passing; ties by name. */
export function sortChecksFailingFirst<T extends PullRequestMenuCheck>(checks: readonly T[]): T[] {
  return [...checks].sort((left, right) => CHECK_ORDER[left.state] - CHECK_ORDER[right.state] || left.name.localeCompare(right.name));
}

/** One line for the merge status: "Merged", "Closed", "Draft", "Has conflicts", "Ready to merge" or "Checking mergeability". */
export function describeMergeStatus(pullRequest: Pick<PullRequestMenuPullRequest, "state" | "isDraft" | "mergeable">, checks: readonly PullRequestMenuCheck[]): string {
  if (pullRequest.state === "merged") return "Merged";
  if (pullRequest.state === "closed") return "Closed";
  if (pullRequest.isDraft) return "Draft";
  if (pullRequest.mergeable === "CONFLICTING") return "Has conflicts";
  if (checks.some((check) => check.state === "fail")) return "Checks failing";
  if (pullRequest.mergeable === "MERGEABLE") return checks.some((check) => check.state === "pending") ? "Checks running" : "Ready to merge";
  return "Checking mergeability";
}

export interface PullRequestMenuModel {
  title: string;
  statusLine: string;
  checks: PullRequestMenuCheck[];
  failing: number;
}

export function buildPullRequestMenuModel(pullRequest: PullRequestMenuPullRequest, checks: readonly PullRequestMenuCheck[]): PullRequestMenuModel {
  return {
    title: `#${pullRequest.number} ${pullRequest.title}`,
    statusLine: describeMergeStatus(pullRequest, checks),
    checks: sortChecksFailingFirst(checks),
    failing: checks.filter((check) => check.state === "fail").length,
  };
}
