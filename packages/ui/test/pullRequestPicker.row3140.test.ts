import assert from "node:assert/strict";
import { test } from "node:test";
import type { GitHubPullRequest } from "@orvlet/shared";
import { buildPullRequestMentionItem, rankPullRequests } from "../src/mentions/providers/pullRequestMention.js";

function pr(number: number, title: string, headRefName: string, author = "ada"): GitHubPullRequest {
  return { number, title, state: "open", isDraft: false, url: `https://github.com/o/r/pull/${number}`, baseRefName: "main", headRefName, author, reviewDecision: null, mergeable: null, updatedAt: null };
}
const list = [pr(120, "Add stash", "feature/stash"), pr(119, "Fix paste", "fix/paste"), pr(12, "Old cleanup", "chore/old", "grace")];

test("row 3140: the task's own branch comes first, the rest stay newest first", () => {
  const ranked = rankPullRequests(list, "", "fix/paste");
  assert.deepEqual(ranked.map((entry) => entry.pr.number), [119, 120, 12]);
  assert.equal(ranked[0]!.linked, true);
});

test("row 3140: digits filter by number prefix and text filters by title, branch or author", () => {
  assert.deepEqual(rankPullRequests(list, "12", null).map((entry) => entry.pr.number), [120, 12]);
  assert.deepEqual(rankPullRequests(list, "paste", null).map((entry) => entry.pr.number), [119]);
  assert.deepEqual(rankPullRequests(list, "grace", null).map((entry) => entry.pr.number), [12]);
});

test("row 3140: the chip is a Markdown link to the pull request", () => {
  const item = buildPullRequestMentionItem(pr(7, "Use [brackets] here", "b"), true);
  assert.equal(item.markdown, "[#7 Use \\[brackets\\] here](https://github.com/o/r/pull/7)");
  assert.match(item.description, /Linked to this task/u);
});
