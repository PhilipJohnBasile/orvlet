// Row 2067 (specs/github.md, "Merge from the location strip"): the Host re-checks the live head and
// checks before the confirmed merge, and refuses a moved head, a failing check or a draft.
import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubCheck, GitHubPullRequestDetails } from "@orvlet/shared";
import { mergeConfirmedPullRequest } from "../src/git/pullRequestMerge.js";

const HEAD = "a".repeat(40);
const details = (over: Partial<GitHubPullRequestDetails> = {}): GitHubPullRequestDetails => ({
  number: 3, title: "t", state: "open", isDraft: false, url: "u", baseRefName: "main", headRefName: "f",
  author: null, reviewDecision: null, mergeable: "MERGEABLE", updatedAt: null, headSha: HEAD, baseSha: "c".repeat(40),
  mergeStateStatus: "CLEAN", ...over,
});
const check = (state: GitHubCheck["state"]): GitHubCheck => ({ name: "ci", workflow: null, state, link: null, startedAt: null, completedAt: null, description: null });

function fake(live: GitHubPullRequestDetails, checks: GitHubCheck[]) {
  const merges: unknown[] = [];
  return {
    merges,
    github: {
      getPullRequestDetails: async () => ({ ok: true as const, value: live }),
      getChecks: async () => ({ ok: true as const, value: checks }),
      mergePullRequest: async (r: unknown) => { merges.push(r); return { ok: true as const, value: { number: 3 } }; },
    },
  };
}
const request = { workspacePath: "/p", number: 3, method: "squash" as const, headSha: HEAD };

test("merges only when the live head equals the confirmed head and checks pass", async () => {
  const { github, merges } = fake(details(), [check("pass")]);
  const result = await mergeConfirmedPullRequest(github, request);
  assert.equal(result.ok, true);
  assert.deepEqual(merges, [request]);
});

test("refuses a moved head, failing checks and drafts before calling merge", async () => {
  for (const [live, checks] of [
    [details({ headSha: "d".repeat(40) }), [check("pass")]],
    [details(), [check("fail")]],
    [details({ isDraft: true }), [check("pass")]],
    [details({ mergeable: "CONFLICTING" }), [check("pass")]],
  ] as const) {
    const { github, merges } = fake(live, [...checks]);
    const result = await mergeConfirmedPullRequest(github, request);
    assert.equal(result.ok, false);
    assert.equal(merges.length, 0);
  }
});
