// Run from packages/ui with: pnpm exec tsx --test test/pullRequestReviewDialog.test.ts
// Submitting a GitHub review (specs/github.md): body rules and the confirming button label.
import assert from "node:assert/strict";
import test from "node:test";
import { GITHUB_REVIEW_BODY_MAX_LENGTH } from "@orvlet/shared";
import {
  canSubmitPullRequestReview,
  describeReviewSubmitLabel,
} from "@/git-action-menu/SubmitPullRequestReviewDialog.js";

test("Approve may be empty; Comment and Request changes need a body", () => {
  assert.equal(canSubmitPullRequestReview("APPROVE", ""), true);
  assert.equal(canSubmitPullRequestReview("COMMENT", "  "), false);
  assert.equal(canSubmitPullRequestReview("REQUEST_CHANGES", ""), false);
  assert.equal(canSubmitPullRequestReview("REQUEST_CHANGES", "Please fix"), true);
  assert.equal(canSubmitPullRequestReview("APPROVE", "x".repeat(GITHUB_REVIEW_BODY_MAX_LENGTH + 1)), false);
});

test("the submit button names the action and the pull request", () => {
  assert.equal(describeReviewSubmitLabel("APPROVE", 12), "Approve pull request #12");
  assert.equal(describeReviewSubmitLabel("COMMENT", 12), "Comment on pull request #12");
  assert.equal(describeReviewSubmitLabel("REQUEST_CHANGES", 12), "Request changes on #12");
});
