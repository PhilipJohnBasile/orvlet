import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubPullRequestReviewInboxItem } from "@orvlet/shared";
import { buildPullRequestStacks } from "../src/git-graph/githubReviewInboxProjection.js";

function pullRequest(
  number: number,
  repository: string,
  baseRefName: string,
  headRefName: string,
  headRepositoryNameWithOwner: string | null = repository,
): GitHubPullRequestReviewInboxItem {
  return {
    number,
    title: `${repository} #${number}`,
    state: "open",
    isDraft: false,
    url: `https://github.com/${repository}/pull/${number}`,
    baseRefName,
    headRefName,
    author: "reviewer",
    reviewDecision: "REVIEW_REQUIRED",
    mergeable: "MERGEABLE",
    updatedAt: null,
    baseRepositoryNameWithOwner: repository,
    headRepositoryNameWithOwner,
  };
}

test("same-number repositories: an unrelated PR stays unstacked", () => {
  const parent = pullRequest(11, "acme/widgets", "main", "feature-base");
  const child = pullRequest(12, "acme/widgets", "feature-base", "feature-child");
  const unrelated = pullRequest(11, "other/widgets", "main", "independent");
  const projection = buildPullRequestStacks([parent, child, unrelated]);
  assert.deepEqual(projection.stacks, [{ root: parent, pullRequests: [parent, child] }]);
  assert.deepEqual(projection.unstacked, [unrelated]);
});

test("same-number repositories: a valid fork-to-base parent stays eligible", () => {
  const parent = pullRequest(31, "contributor/widgets", "main", "feature-base", "acme/widgets");
  const child = pullRequest(31, "acme/widgets", "feature-base", "feature-child");
  const projection = buildPullRequestStacks([parent, child]);
  assert.deepEqual(projection.stacks, [{ root: parent, pullRequests: [parent, child] }]);
  assert.deepEqual(projection.unstacked, []);
});

test("conflicting duplicate identities stay unstacked without disturbing another stack", () => {
  const first = pullRequest(8, "acme/widgets", "main", "feature");
  const conflicting = pullRequest(8, "ACME/WIDGETS", "main", "other", "acme/widgets");
  const child = pullRequest(9, "acme/widgets", "feature", "next");
  const parent = pullRequest(20, "other/widgets", "main", "base");
  const otherChild = pullRequest(21, "other/widgets", "base", "next");
  const items = Object.freeze([first, conflicting, child, parent, otherChild].map((item) => Object.freeze(item)));
  const projection = buildPullRequestStacks(items);
  assert.deepEqual(projection.stacks, [{ root: parent, pullRequests: [parent, otherChild] }]);
  assert.deepEqual(projection.unstacked, [first, conflicting, child]);
});

test("repository casing is normalized while branch names remain exact", () => {
  const parent = pullRequest(1, "Acme/Widgets", "main", "Feature", "ACME/WIDGETS");
  const child = pullRequest(2, "acme/widgets", "Feature", "next");
  const otherCase = pullRequest(3, "acme/widgets", "feature", "lowercase");
  const projection = buildPullRequestStacks([parent, child, otherCase]);
  assert.deepEqual(projection.stacks, [{ root: parent, pullRequests: [parent, child] }]);
  assert.deepEqual(projection.unstacked, [otherCase]);
});

test("matching branch names do not link across unrelated or deleted head repositories", () => {
  const foreign = pullRequest(1, "other/widgets", "main", "feature-base");
  const deletedFork = pullRequest(2, "acme/widgets", "main", "feature-base", null);
  const child = pullRequest(3, "acme/widgets", "feature-base", "feature-child");
  const items = [foreign, deletedFork, child];
  assert.deepEqual(buildPullRequestStacks(items), { stacks: [], unstacked: items });
});

test("ambiguous parent branches and sibling children remain unstacked", () => {
  const first = pullRequest(1, "acme/widgets", "main", "feature-base");
  const duplicateBranch = pullRequest(2, "acme/widgets", "main", "feature-base");
  const child = pullRequest(3, "acme/widgets", "feature-base", "feature-child");
  const ambiguousParents = [first, duplicateBranch, child];
  assert.deepEqual(buildPullRequestStacks(ambiguousParents), { stacks: [], unstacked: ambiguousParents });
  const sibling = pullRequest(4, "acme/widgets", "feature-base", "feature-sibling");
  const ambiguousChildren = [first, child, sibling];
  assert.deepEqual(buildPullRequestStacks(ambiguousChildren), { stacks: [], unstacked: ambiguousChildren });
});

test("cycles, duplicate self-links, and matching-parent conflicts stay unstacked", () => {
  const first = pullRequest(1, "acme/widgets", "second", "first");
  const second = pullRequest(2, "acme/widgets", "first", "second");
  const cycle = [first, second];
  assert.deepEqual(buildPullRequestStacks(cycle), { stacks: [], unstacked: cycle });
  const same = pullRequest(8, "Acme/Widgets", "branch", "branch");
  const duplicate = pullRequest(8, "acme/widgets", "branch", "branch");
  const duplicates = [same, duplicate];
  assert.deepEqual(buildPullRequestStacks(duplicates), { stacks: [], unstacked: duplicates });
  const conflicting = pullRequest(8, "acme/widgets", "release", "branch");
  const child = pullRequest(9, "acme/widgets", "branch", "child");
  const conflictingParents = [same, conflicting, child];
  assert.deepEqual(buildPullRequestStacks(conflictingParents), {
    stacks: [], unstacked: conflictingParents,
  });
});

test("projection preserves readonly input, order, and original PR objects", () => {
  const parent = Object.freeze(pullRequest(4, "acme/widgets", "main", "base"));
  const child = Object.freeze(pullRequest(5, "acme/widgets", "base", "next"));
  const separate = Object.freeze(pullRequest(9, "other/widgets", "main", "separate"));
  const items = Object.freeze([separate, child, parent]);
  const before = JSON.stringify(items);
  const projection = buildPullRequestStacks(items);
  assert.equal(JSON.stringify(items), before);
  assert.equal(projection.stacks[0]?.root, parent);
  assert.equal(projection.stacks[0]?.pullRequests[1], child);
  assert.equal(projection.unstacked[0], separate);
});
