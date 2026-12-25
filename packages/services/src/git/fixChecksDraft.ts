// "Fix in Checks" (specs/pull-request-watch.md, "Fix in Checks"): the failing check names and their
// reported output as text for the task's composer. Nothing is sent; the user edits it first.
import type { GitHubCheck, GitHubFixChecksDraft, GitHubPullRequestNumberRequest, GitHubResult } from "@orvlet/shared";
import {
  type FailedRunLog,
  failingChecks,
  failingRunIds,
  truncateLogs,
} from "../pull-request-watch/pullRequestWatchMessages.js";

export interface FixChecksDraftPorts {
  getChecks(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubCheck[]>>;
  getFailedRunLog(request: GitHubPullRequestNumberRequest & { runId: string }): Promise<GitHubResult<string>>;
}

/** Pure: the draft for these failing checks and failed-run logs. */
export function formatFixChecksDraft(number: number, checks: readonly GitHubCheck[], logs: readonly FailedRunLog[]): string {
  const failing = failingChecks(checks);
  const lines = [
    `Fix the failing checks on pull request #${number}. Find the cause, fix it, run the relevant tests locally, then commit and push the fix.`,
    "",
    "Failing checks:",
    ...failing.map((check) => {
      const name = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
      const reported = check.description?.trim();
      return `- ${name}${reported ? `: ${reported}` : ""}${check.link ? ` (${check.link})` : ""}`;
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
  return lines.join("\n");
}

/** Reads the PR's checks and the failed-run logs of at most three GitHub Actions runs. */
export async function buildFixChecksDraft(
  ports: FixChecksDraftPorts,
  request: GitHubPullRequestNumberRequest,
): Promise<GitHubResult<GitHubFixChecksDraft>> {
  const checks = await ports.getChecks(request);
  if (!checks.ok) return checks;
  const failing = failingChecks(checks.value);
  if (failing.length === 0) {
    return { ok: false, error: { code: "failed", message: "No check is failing on this pull request." } };
  }
  const logs: FailedRunLog[] = [];
  for (const runId of failingRunIds(checks.value)) {
    const result = await ports.getFailedRunLog({ ...request, runId });
    logs.push(result.ok ? { runId, text: result.value } : { runId, text: null, unavailable: result.error.message });
  }
  return {
    ok: true,
    value: {
      text: formatFixChecksDraft(request.number, checks.value, logs),
      failingChecks: failing.map((check) => (check.workflow ? `${check.workflow} / ${check.name}` : check.name)),
      logRuns: logs.filter((log) => log.text !== null).length,
    },
  };
}
