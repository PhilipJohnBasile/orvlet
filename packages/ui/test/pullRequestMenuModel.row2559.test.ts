import assert from "node:assert/strict";
import test from "node:test";
import { buildPullRequestMenuModel, describeMergeStatus, sortChecksFailingFirst } from "../src/v4/pullRequestMenuModel.js";

const pr = { number: 7, title: "Add menu", state: "open" as const, isDraft: false, url: "https://example.invalid/pr/7", mergeable: "MERGEABLE", reviewDecision: null };

test("checks are listed failing first, then pending, then the rest", () => {
  const sorted = sortChecksFailingFirst([
    { name: "lint", state: "pass", link: null },
    { name: "build", state: "fail", link: null },
    { name: "deploy", state: "pending", link: null },
    { name: "a-test", state: "fail", link: null },
  ]);
  assert.deepEqual(sorted.map((check) => check.name), ["a-test", "build", "deploy", "lint"]);
});

test("the merge status line follows state, draft, conflicts and checks", () => {
  assert.equal(describeMergeStatus({ ...pr, state: "merged" }, []), "Merged");
  assert.equal(describeMergeStatus({ ...pr, isDraft: true }, []), "Draft");
  assert.equal(describeMergeStatus({ ...pr, mergeable: "CONFLICTING" }, []), "Has conflicts");
  assert.equal(describeMergeStatus(pr, [{ name: "x", state: "fail", link: null }]), "Checks failing");
  assert.equal(describeMergeStatus(pr, [{ name: "x", state: "pending", link: null }]), "Checks running");
  assert.equal(describeMergeStatus(pr, [{ name: "x", state: "pass", link: null }]), "Ready to merge");
  assert.equal(describeMergeStatus({ ...pr, mergeable: null }, []), "Checking mergeability");
});

test("the model carries the title with its number and the failing count", () => {
  const model = buildPullRequestMenuModel(pr, [{ name: "x", state: "fail", link: null }, { name: "y", state: "pass", link: null }]);
  assert.equal(model.title, "#7 Add menu");
  assert.equal(model.failing, 1);
  assert.equal(model.checks[0]?.name, "x");
});
