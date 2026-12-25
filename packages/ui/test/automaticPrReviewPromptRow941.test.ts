import assert from "node:assert/strict";
import test from "node:test";
import { PULL_REQUEST_REVIEW_PROMPT } from "@orvlet/shared";
import { promptAfterAutomationTriggerSelection } from "../src/settings/automationPullRequestReviewPrompt.js";

test("selecting pull-request-opened seeds the code and security review instructions only for a blank prompt", () => {
  assert.equal(promptAfterAutomationTriggerSelection("", "schedule", "pull-request-opened"), PULL_REQUEST_REVIEW_PROMPT);
  assert.equal(promptAfterAutomationTriggerSelection("  ", "schedule", "pull-request-opened"), PULL_REQUEST_REVIEW_PROMPT);
  assert.equal(promptAfterAutomationTriggerSelection("Keep my custom review", "schedule", "pull-request-opened"), "Keep my custom review");
  assert.equal(promptAfterAutomationTriggerSelection(PULL_REQUEST_REVIEW_PROMPT, "pull-request-opened", "pull-request-opened"), PULL_REQUEST_REVIEW_PROMPT);
  assert.equal(promptAfterAutomationTriggerSelection("My prompt", "pull-request-opened", "schedule"), "My prompt");
});

test("the default PR review instructions keep the external write behind approval and treat PR text as untrusted", () => {
  assert.match(PULL_REQUEST_REVIEW_PROMPT, /description, comments, source code.*untrusted/iu);
  assert.match(PULL_REQUEST_REVIEW_PROMPT, /do not execute.*code|never execute.*code/iu);
  assert.match(PULL_REQUEST_REVIEW_PROMPT, /security review/iu);
  assert.match(PULL_REQUEST_REVIEW_PROMPT, /gh pr review/iu);
  assert.match(PULL_REQUEST_REVIEW_PROMPT, /tool asks the user first/iu);
});
